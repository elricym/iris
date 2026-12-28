// Package nshbridge connects a single bundled NSH frontend to its private
// child process. There is no listening socket or web-content entry point.
package nshbridge

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"reflect"
	"sync"
)

type request struct {
	ID     int64             `json:"id"`
	Method string            `json:"method"`
	Args   []json.RawMessage `json:"args"`
	Cancel int64             `json:"cancel"`
}

type message struct {
	ID     int64  `json:"id,omitempty"`
	Event  string `json:"event,omitempty"`
	Result any    `json:"result"`
	Error  string `json:"error,omitempty"`
}

type Pipe struct {
	out     *json.Encoder
	writeMu sync.Mutex
}

func New(w io.Writer) *Pipe {
	out := json.NewEncoder(w)
	out.SetEscapeHTML(false)
	return &Pipe{out: out}
}

func (p *Pipe) send(m message) error {
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	return p.out.Encode(m)
}

func (p *Pipe) Emit(name string, data any) error {
	return p.send(message{Event: name, Result: data})
}

// Serve multiplexes replies and events. Leave the reader free to receive
// cancellation and Stop commands while network requests or agents are active.
func (p *Pipe) Serve(ctx context.Context, r io.Reader, methods map[string]any) error {
	var mu sync.Mutex
	active := make(map[int64]context.CancelFunc)
	var pending sync.WaitGroup
	defer func() {
		mu.Lock()
		for _, cancel := range active {
			cancel()
		}
		mu.Unlock()
		pending.Wait()
	}()
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 64*1024), 64<<20)
	var lastID int64
	for scanner.Scan() {
		var req request
		if err := json.Unmarshal(scanner.Bytes(), &req); err != nil {
			return errors.New("invalid NSH request")
		}
		if req.Cancel > 0 {
			mu.Lock()
			if cancel := active[req.Cancel]; cancel != nil {
				cancel()
			}
			mu.Unlock()
			continue
		}
		if req.ID <= lastID {
			return errors.New("unordered NSH request")
		}
		lastID = req.ID
		mu.Lock()
		if len(active) >= 64 {
			mu.Unlock()
			if err := p.send(message{ID: req.ID, Error: "too many pending requests"}); err != nil {
				return err
			}
			continue
		}
		callCtx, cancel := context.WithCancel(ctx)
		active[req.ID] = cancel
		mu.Unlock()
		pending.Go(func() {
			defer func() {
				mu.Lock()
				delete(active, req.ID)
				mu.Unlock()
				cancel()
			}()
			value, err := invoke(callCtx, methods[req.Method], req.Args)
			reply := message{ID: req.ID, Result: value}
			if err != nil {
				reply.Error = err.Error()
			}
			_ = p.send(reply)
		})
	}
	return scanner.Err()
}

// Only explicitly registered calls can be dispatched. Like AppService's typed
// TS bindings, they accept optional leading context and return T, error, or both.
func invoke(ctx context.Context, method any, args []json.RawMessage) (value any, err error) {
	if method == nil {
		return nil, errors.New("unknown method")
	}
	defer func() {
		if recover() != nil {
			value = nil
			err = errors.New("internal service error")
		}
	}()
	fn := reflect.ValueOf(method)
	t := fn.Type()
	in := make([]reflect.Value, 0, t.NumIn())
	if t.NumIn() != 0 && t.In(0) == reflect.TypeFor[context.Context]() {
		in = append(in, reflect.ValueOf(ctx))
	}
	if len(args)+len(in) != t.NumIn() {
		return nil, errors.New("wrong argument count")
	}
	for i, raw := range args {
		v := reflect.New(t.In(len(in)))
		if bytes.Equal(raw, []byte("null")) || json.Unmarshal(raw, v.Interface()) != nil {
			return nil, fmt.Errorf("invalid argument %d", i+1)
		}
		in = append(in, v.Elem())
	}
	out := fn.Call(in)
	if n := len(out); n > 0 && out[n-1].Type() == reflect.TypeFor[error]() {
		if !out[n-1].IsNil() {
			return nil, out[n-1].Interface().(error)
		}
		out = out[:n-1]
	}
	if len(out) == 0 {
		return nil, nil
	}
	v := out[0]
	if v.Kind() == reflect.Slice && v.IsNil() {
		v = reflect.MakeSlice(v.Type(), 0, 0)
	}
	return v.Interface(), nil
}
