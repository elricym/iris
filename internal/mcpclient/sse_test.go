package mcpclient

import (
	"errors"
	"io"
	"strings"
	"testing"
	"testing/iotest"
)

func readAllEvents(t *testing.T, r io.Reader, max int) ([]sseEvent, error) {
	t.Helper()
	sr := newSSEReader(r, max)
	var out []sseEvent
	for {
		ev, err := sr.next()
		if err != nil {
			if errors.Is(err, io.EOF) {
				return out, nil
			}
			return out, err
		}
		out = append(out, *ev)
	}
}

func TestSSEParser(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want []string // event|id|data
	}{
		{"lf", "data: a\n\n", []string{"||a"}},
		{"crlf", "data: a\r\n\r\n", []string{"||a"}},
		{"lone cr", "data: a\r\rdata: b\r\r", []string{"||a", "||b"}},
		{"multiline", "data: a\ndata: b\ndata:c\n\n", []string{"||a\nb\nc"}},
		{"empty data line", "data\ndata: x\n\n", []string{"||\nx"}},
		{"comments ignored", ": hi\n:\ndata: a\n: mid\n\n", []string{"||a"}},
		{"event and id", "event: message\nid: 42\ndata: {}\n\n", []string{"message|42|{}"}},
		{"only one space stripped", "data:  two\n\n", []string{"|| two"}},
		{"no data no dispatch", "event: ping\n\ndata: a\n\n", []string{"||a"}},
		{"unknown fields", "retry: 10\nfoo: bar\ndata: a\n\n", []string{"||a"}},
		{"partial at eof discarded", "data: a\n\ndata: partial", []string{"||a"}},
		{"crlf split across reads", "data: a\r", nil},
		{"leading bom stripped", "\xEF\xBB\xBFdata: a\n\n", []string{"||a"}},
		{"only one bom stripped", "\xEF\xBB\xBF\xEF\xBB\xBFdata: a\n\n", nil},
		{"bom before comment", "\xEF\xBB\xBF: hi\ndata: b\n\n", []string{"||b"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			evs, err := readAllEvents(t, iotest.OneByteReader(strings.NewReader(tc.in)), 1<<20)
			if err != nil {
				t.Fatal(err)
			}
			var got []string
			for _, e := range evs {
				got = append(got, e.Event+"|"+e.ID+"|"+string(e.Data))
			}
			if strings.Join(got, ";") != strings.Join(tc.want, ";") {
				t.Fatalf("got %q want %q", got, tc.want)
			}
		})
	}
}

func TestSSEParserLargeEventBeyondScannerLimit(t *testing.T) {
	payload := strings.Repeat("0123456789", 50_000) // 500 KB single line
	evs, err := readAllEvents(t, strings.NewReader("data: "+payload+"\r\n\r\n"), 1<<20)
	if err != nil || len(evs) != 1 || string(evs[0].Data) != payload {
		t.Fatalf("err %v, events %d", err, len(evs))
	}
}

func TestSSEParserLimits(t *testing.T) {
	_, err := readAllEvents(t, strings.NewReader("data: "+strings.Repeat("x", 100)+"\n\n"), 50)
	if !errors.Is(err, ErrResponseTooLarge) {
		t.Fatalf("line limit err = %v", err)
	}
	in := strings.Repeat("data: "+strings.Repeat("x", 30)+"\n", 5) + "\n"
	_, err = readAllEvents(t, strings.NewReader(in), 100)
	if !errors.Is(err, ErrResponseTooLarge) {
		t.Fatalf("event limit err = %v", err)
	}
}

func TestLimitReader(t *testing.T) {
	lr := &limitReader{r: strings.NewReader("abcdef"), n: 6}
	if b, err := io.ReadAll(lr); err != nil || string(b) != "abcdef" {
		t.Fatalf("exact limit: %q %v", b, err)
	}
	lr = &limitReader{r: strings.NewReader("abcdefg"), n: 6}
	if _, err := io.ReadAll(lr); !errors.Is(err, ErrResponseTooLarge) {
		t.Fatalf("over limit: %v", err)
	}
}
