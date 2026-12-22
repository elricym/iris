package mcpclient

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
)

// ErrResponseTooLarge is returned when a response exceeds the configured byte limit.
var ErrResponseTooLarge = errors.New("mcpclient: response exceeds size limit")

// sseEvent is one dispatched server-sent event.
type sseEvent struct {
	Event string
	ID    string
	Data  []byte
}

// sseReader parses text/event-stream per the WHATWG HTML spec. It reads byte
// by byte from a bufio.Reader instead of using bufio.Scanner, so a single
// data line may be arbitrarily large (bounded only by maxEvent), and it
// accepts LF, CRLF and lone CR line endings. A partial event at EOF is
// discarded as the spec requires.
type sseReader struct {
	r        *bufio.Reader
	maxEvent int
	skipLF   bool // previous line ended with CR; swallow an immediate LF
	started  bool // the leading BOM check has run
	line     bytes.Buffer
}

var utf8BOM = []byte{0xEF, 0xBB, 0xBF}

func newSSEReader(r io.Reader, maxEvent int) *sseReader {
	return &sseReader{r: bufio.NewReaderSize(r, 32<<10), maxEvent: maxEvent}
}

func (s *sseReader) readLine() ([]byte, error) {
	s.line.Reset()
	for {
		b, err := s.r.ReadByte()
		if err != nil {
			return nil, err
		}
		if s.skipLF {
			s.skipLF = false
			if b == '\n' {
				continue
			}
		}
		switch b {
		case '\n':
			return s.line.Bytes(), nil
		case '\r':
			s.skipLF = true
			return s.line.Bytes(), nil
		}
		s.line.WriteByte(b)
		if s.line.Len() > s.maxEvent {
			return nil, fmt.Errorf("%w: SSE line longer than %d bytes", ErrResponseTooLarge, s.maxEvent)
		}
	}
}

// next returns the next event that carries data.
func (s *sseReader) next() (*sseEvent, error) {
	if !s.started {
		s.started = true
		// WHATWG: a single UTF-8 BOM at the start of the stream is ignored.
		if b, err := s.r.Peek(len(utf8BOM)); err == nil && bytes.Equal(b, utf8BOM) {
			_, _ = s.r.Discard(len(utf8BOM))
		}
	}
	var (
		data    bytes.Buffer
		hasData bool
		ev      sseEvent
	)
	for {
		line, err := s.readLine()
		if err != nil {
			return nil, err
		}
		if len(line) == 0 {
			if !hasData {
				ev = sseEvent{}
				continue
			}
			ev.Data = bytes.Clone(data.Bytes())
			return &ev, nil
		}
		if line[0] == ':' {
			continue // comment / keep-alive
		}
		field, value := line, []byte(nil)
		if i := bytes.IndexByte(line, ':'); i >= 0 {
			field, value = line[:i], line[i+1:]
			if len(value) > 0 && value[0] == ' ' {
				value = value[1:]
			}
		}
		switch string(field) {
		case "data":
			if hasData {
				data.WriteByte('\n')
			}
			data.Write(value)
			hasData = true
			if data.Len() > s.maxEvent {
				return nil, fmt.Errorf("%w: SSE event larger than %d bytes", ErrResponseTooLarge, s.maxEvent)
			}
		case "event":
			ev.Event = string(value)
		case "id":
			if bytes.IndexByte(value, 0) < 0 {
				ev.ID = string(value)
			}
		}
	}
}

// limitReader fails with ErrResponseTooLarge (instead of a silent EOF) once
// more than n bytes have been read.
type limitReader struct {
	r io.Reader
	n int64
}

func (l *limitReader) Read(p []byte) (int, error) {
	if l.n < 0 {
		return 0, ErrResponseTooLarge
	}
	if int64(len(p)) > l.n+1 {
		p = p[:l.n+1]
	}
	n, err := l.r.Read(p)
	l.n -= int64(n)
	if l.n < 0 {
		return n, ErrResponseTooLarge
	}
	return n, err
}
