package nshbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"
	"time"
)

func TestDispatchAndFailures(t *testing.T) {
	var output bytes.Buffer
	methods := map[string]any{
		"echo":  func(s string, n int) (string, error) { return strings.Repeat(s, n), nil },
		"void":  func() {},
		"bad":   func() error { return errors.New("expected error") },
		"list":  func() []string { return nil },
		"panic": func() { panic("sensitive detail") },
	}
	input := `{"id":1,"method":"echo","args":["中文\n🚀",2]}
{"id":2,"method":"bad"}
{"id":3,"method":"void"}
{"id":4,"method":"list"}
{"id":5,"method":"panic"}
{"id":6,"method":"echo","args":["wrong",null]}
{"id":7,"method":"unknown"}
{"id":8,"method":"echo"}
`
	if err := New(&output).Serve(t.Context(), strings.NewReader(input), methods); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(output.String(), "sensitive detail") {
		t.Fatal("leaked panic")
	}
	got := map[int64]message{}
	dec := json.NewDecoder(&output)
	for dec.More() {
		var m message
		if err := dec.Decode(&m); err != nil {
			t.Fatal(err)
		}
		got[m.ID] = m
	}
	if len(got) != 8 || got[1].Result != "中文\n🚀中文\n🚀" || got[2].Error != "expected error" || got[3].Error != "" {
		t.Fatalf("unexpected replies: %+v", got)
	}
	if a, ok := got[4].Result.([]any); !ok || len(a) != 0 {
		t.Fatalf("want []: %+v", got[4])
	}
	for i := int64(5); i <= 8; i++ {
		if got[i].Error == "" {
			t.Fatalf("expected failure: %+v", got[i])
		}
	}
}

func TestConcurrentEventsCancellationAndEOF(t *testing.T) {
	input, writer := io.Pipe()
	output, reader := io.Pipe()
	defer input.Close()
	defer output.Close()
	pipe := New(reader)
	done := make(chan error, 1)
	go func() {
		defer reader.Close()
		done <- pipe.Serve(context.Background(), input, map[string]any{
			"wait": func(ctx context.Context) error {
				if err := pipe.Emit("agent:log", "running"); err != nil {
					return err
				}
				<-ctx.Done()
				return ctx.Err()
			},
			"stop": func() string { return "ok" },
		})
	}()
	dec := json.NewDecoder(output)
	read := func() message {
		t.Helper()
		var msg message
		if err := dec.Decode(&msg); err != nil {
			t.Fatal(err)
		}
		return msg
	}
	fmt.Fprintln(writer, `{"id":1,"method":"wait"}`)
	if read().Event != "agent:log" {
		t.Fatal("event failed")
	}
	fmt.Fprintln(writer, `{"id":2,"method":"stop"}`)
	if stop := read(); stop.ID != 2 || stop.Result != "ok" {
		t.Fatal("blocked stop")
	}
	fmt.Fprintln(writer, `{"cancel":1}`)
	if stopped := read(); stopped.ID != 1 || stopped.Error != "context canceled" {
		t.Fatalf("unresponsive cancel: %#v", stopped)
	}
	fmt.Fprintln(writer, `{"id":3,"method":"wait"}`)
	if read().Event != "agent:log" {
		t.Fatal("second event failed")
	}
	writer.Close()
	if read().Error != "context canceled" {
		t.Fatal("EOF did not cancel")
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("service failed to drain")
	}
}

func TestPipeLargeDocument(t *testing.T) {
	payload := strings.Repeat("行<🕊>\n", 1<<20)
	req, err := json.Marshal(map[string]any{"id": 1, "method": "echo", "args": []string{payload}})
	if err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	err = New(&output).Serve(t.Context(), bytes.NewReader(req), map[string]any{"echo": func(s string) string { return s }})
	if err != nil {
		t.Fatal(err)
	}
	var response message
	if err = json.Unmarshal(output.Bytes(), &response); err != nil || response.Result != payload {
		t.Fatalf("large round trip failed: %v", err)
	}
}
