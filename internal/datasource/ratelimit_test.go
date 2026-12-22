package datasource

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fakeClock records sleeps and advances virtual time instead of waiting.
type fakeClock struct {
	mu    sync.Mutex
	now   time.Time
	slept []time.Duration
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Sleep(ctx context.Context, d time.Duration) error {
	c.mu.Lock()
	c.slept = append(c.slept, d)
	if d > 0 {
		c.now = c.now.Add(d)
	}
	c.mu.Unlock()
	return ctx.Err()
}

func (c *fakeClock) total() time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	var t time.Duration
	for _, d := range c.slept {
		t += d
	}
	return t
}

func newTestLimiter(c *fakeClock, opts LimiterOptions) *Limiter {
	opts.Now, opts.Sleep = c.Now, c.Sleep
	return NewLimiter(opts)
}

func TestLimiterTokenBucket(t *testing.T) {
	c := &fakeClock{now: time.Unix(1000, 0)}
	l := newTestLimiter(c, LimiterOptions{Rate: 3, Burst: 3})
	for i := 0; i < 9; i++ {
		if err := l.Wait(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	// 3 free, then 6 more at 3/s = 2s of waiting.
	if got := c.total(); got < 1990*time.Millisecond || got > 2010*time.Millisecond {
		t.Fatalf("waited %v, want ~2s", got)
	}
}

func TestLimiterHonorsRetryAfterAndPausesConnection(t *testing.T) {
	c := &fakeClock{now: time.Unix(1000, 0)}
	l := newTestLimiter(c, LimiterOptions{Rate: 100, Burst: 100})
	var n int
	err := l.Do(context.Background(), func(context.Context) error {
		n++
		if n == 1 {
			return &RetryableError{RateLimited: true, RetryAfter: 7 * time.Second, Err: errors.New("429")}
		}
		return nil
	})
	if err != nil || n != 2 {
		t.Fatalf("err=%v attempts=%d", err, n)
	}
	if got := c.total(); got < 7*time.Second || got > 7100*time.Millisecond {
		t.Fatalf("waited %v, want the server's 7s", got)
	}
	// The pause applies to the whole connection: set one, and an unrelated
	// request waits too.
	l.Pause(4 * time.Second)
	before := c.total()
	if err := l.Wait(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := c.total() - before; got < 4*time.Second {
		t.Fatalf("other request waited %v, want >= 4s", got)
	}
}

func TestLimiterBoundedRetries(t *testing.T) {
	c := &fakeClock{now: time.Unix(1000, 0)}
	l := newTestLimiter(c, LimiterOptions{Rate: 100, Burst: 100, MaxAttempts: 3, BaseDelay: 100 * time.Millisecond, MaxWait: 10 * time.Second})
	cause := errors.New("HTTP 429")

	// Exhausted attempts → RateLimitError with the cause.
	var n int
	err := l.Do(context.Background(), func(context.Context) error {
		n++
		return &RetryableError{RateLimited: true, Err: cause}
	})
	var rl *RateLimitError
	if !errors.As(err, &rl) || !errors.Is(err, ErrRateLimited) || !errors.Is(err, cause) || n != 3 {
		t.Fatalf("err=%v attempts=%d", err, n)
	}

	// A Retry-After above MaxWait fails at once instead of blocking.
	n = 0
	err = l.Do(context.Background(), func(context.Context) error {
		n++
		return &RetryableError{RateLimited: true, RetryAfter: time.Hour, Err: cause}
	})
	if !errors.As(err, &rl) || rl.RetryAfter != time.Hour || n != 1 {
		t.Fatalf("long Retry-After: err=%v attempts=%d", err, n)
	}

	// Transient (non rate-limit) errors back off exponentially and return the cause.
	n = 0
	transient := errors.New("HTTP 503")
	before := c.total()
	err = l.Do(context.Background(), func(context.Context) error {
		n++
		return &RetryableError{Err: transient}
	})
	if err != transient || n != 3 {
		t.Fatalf("transient: err=%v attempts=%d", err, n)
	}
	// Jittered: attempt 1 waits 50–100ms, attempt 2 waits 100–200ms.
	if got := c.total() - before; got < 150*time.Millisecond || got > 300*time.Millisecond {
		t.Fatalf("backoff total %v", got)
	}

	// Non-retryable errors are returned immediately.
	plain := errors.New("404")
	n = 0
	if err := l.Do(context.Background(), func(context.Context) error { n++; return plain }); err != plain || n != 1 {
		t.Fatalf("plain: %v, %d", err, n)
	}
}

func TestLimiterCancellationDuringPause(t *testing.T) {
	l := NewLimiter(LimiterOptions{Rate: 100, Burst: 100, MaxWait: time.Minute})
	ctx, cancel := context.WithCancel(context.Background())
	var calls atomic.Int32
	time.AfterFunc(50*time.Millisecond, cancel)
	start := time.Now()
	err := l.Do(ctx, func(context.Context) error {
		calls.Add(1)
		return &RetryableError{RateLimited: true, RetryAfter: 30 * time.Second}
	})
	if !errors.Is(err, context.Canceled) || time.Since(start) > 2*time.Second || calls.Load() != 1 {
		t.Fatalf("err=%v after %v, calls=%d", err, time.Since(start), calls.Load())
	}
	// An already-cancelled context never calls fn.
	if err := l.Do(ctx, func(context.Context) error { calls.Add(1); return nil }); !errors.Is(err, context.Canceled) || calls.Load() != 1 {
		t.Fatalf("pre-cancelled: %v", err)
	}
}

func TestParseRetryAfter(t *testing.T) {
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	cases := map[string]time.Duration{
		"":                              0,
		"3":                             3 * time.Second,
		" 0.5 ":                         500 * time.Millisecond,
		"-1":                            0,
		"junk":                          0,
		"999999":                        0,
		"Tue, 22 Dec 2026 12:00:10 GMT": 10 * time.Second,
		"Tue, 22 Dec 2026 11:00:00 GMT": 0,
	}
	for in, want := range cases {
		if got := ParseRetryAfter(in, now); got != want {
			t.Errorf("ParseRetryAfter(%q) = %v, want %v", in, got, want)
		}
	}
}
