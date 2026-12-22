package datasource

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// RetryableError marks a request that may succeed when retried later: the
// server rate limited it (RateLimited) or failed transiently (5xx). A
// RetryAfter > 0 is the server's own instruction (HTTP Retry-After, MCP
// retry_after_seconds) and is always honored over the computed backoff.
type RetryableError struct {
	RateLimited bool
	RetryAfter  time.Duration
	Err         error
}

func (e *RetryableError) Error() string {
	if e.Err != nil {
		return e.Err.Error()
	}
	if e.RateLimited {
		return "rate limited"
	}
	return "temporary failure"
}

func (e *RetryableError) Unwrap() error { return e.Err }

// ErrRateLimited is returned (wrapped in *RateLimitError) once retries are
// exhausted, or when the server asks for a pause longer than the policy allows.
var ErrRateLimited = errors.New("datasource: rate limited by the remote service")

// RateLimitError reports a request abandoned because of rate limiting.
type RateLimitError struct {
	// RetryAfter is how long the server asked to wait (0 if unknown).
	RetryAfter time.Duration
	Err        error
}

func (e *RateLimitError) Error() string {
	if e.RetryAfter > 0 {
		return fmt.Sprintf("%v (retry after %s)", ErrRateLimited, e.RetryAfter.Round(time.Second))
	}
	return ErrRateLimited.Error()
}

func (e *RateLimitError) Unwrap() []error { return []error{ErrRateLimited, e.Err} }

// LimiterOptions configures a Limiter.
type LimiterOptions struct {
	// Rate is the steady request rate per second (default 3, Notion's documented average).
	Rate float64
	// Burst is how many requests may start back to back (default 3).
	Burst int
	// MaxAttempts bounds tries per request, including the first (default 4).
	MaxAttempts int
	// BaseDelay is the first computed backoff when the server gives no
	// Retry-After; it doubles per attempt with jitter (default 500ms).
	BaseDelay time.Duration
	// MaxWait is the longest single pause the limiter accepts. A server asking
	// for more fails the request immediately with *RateLimitError instead of
	// blocking the UI (default 30s).
	MaxWait time.Duration

	// Now and Sleep are test hooks. Sleep must return ctx.Err() when ctx ends.
	Now   func() time.Time
	Sleep func(ctx context.Context, d time.Duration) error
}

// Limiter is a token bucket shared by every request of one connection, plus a
// connection-wide pause: when the server says "retry after N seconds", every
// request of the connection waits, not just the one that was refused.
// It is safe for concurrent use.
type Limiter struct {
	opts     LimiterOptions
	interval time.Duration

	mu          sync.Mutex
	tokens      float64
	last        time.Time
	pausedUntil time.Time
}

// NewLimiter returns a limiter with defaults filled in.
func NewLimiter(opts LimiterOptions) *Limiter {
	if opts.Rate <= 0 {
		opts.Rate = 3
	}
	if opts.Burst <= 0 {
		opts.Burst = 3
	}
	if opts.MaxAttempts <= 0 {
		opts.MaxAttempts = 4
	}
	if opts.BaseDelay <= 0 {
		opts.BaseDelay = 500 * time.Millisecond
	}
	if opts.MaxWait <= 0 {
		opts.MaxWait = 30 * time.Second
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.Sleep == nil {
		opts.Sleep = sleepCtx
	}
	return &Limiter{
		opts:     opts,
		interval: time.Duration(float64(time.Second) / opts.Rate),
		tokens:   float64(opts.Burst),
	}
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// reserve takes one token and returns how long the caller must wait first.
func (l *Limiter) reserve() time.Duration {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.opts.Now()
	if !l.last.IsZero() {
		l.tokens = min(float64(l.opts.Burst), l.tokens+now.Sub(l.last).Seconds()*l.opts.Rate)
	}
	l.last = now
	var wait time.Duration
	if l.tokens < 1 {
		wait = time.Duration((1 - l.tokens) * float64(l.interval))
	}
	l.tokens--
	if pause := l.pausedUntil.Sub(now); pause > wait {
		wait = pause
	}
	return wait
}

// pauseRemaining is how much of a server-mandated pause is left.
func (l *Limiter) pauseRemaining() time.Duration {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.pausedUntil.Sub(l.opts.Now())
}

// maxRewaits bounds how often a waiter that woke up goes back to sleep for a
// pause set while it slept.
const maxRewaits = 8

// Wait blocks until the connection may send one request, or ctx ends. While
// the connection is paused for longer than MaxWait it fails at once with
// *RateLimitError instead of blocking. A waiter that wakes up re-checks the
// pause: another request may have been told to back off meanwhile.
func (l *Limiter) Wait(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if left := l.pauseRemaining(); left > l.opts.MaxWait {
		return &RateLimitError{RetryAfter: left}
	}
	wait := l.reserve()
	for round := 0; ; round++ {
		if err := l.opts.Sleep(ctx, wait); err != nil {
			return err
		}
		left := l.pauseRemaining()
		if left <= 0 || round >= maxRewaits {
			return nil
		}
		if left > l.opts.MaxWait {
			return &RateLimitError{RetryAfter: left}
		}
		wait = left
	}
}

// Pause holds every request of the connection for at least d.
func (l *Limiter) Pause(d time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if until := l.opts.Now().Add(d); until.After(l.pausedUntil) {
		l.pausedUntil = until
	}
}

// Do runs fn under the limiter, retrying *RetryableError failures with the
// server's Retry-After (or jittered exponential backoff) up to MaxAttempts.
// Every wait is cancellable through ctx and bounded by MaxWait.
func (l *Limiter) Do(ctx context.Context, fn func(ctx context.Context) error) error {
	for attempt := 1; ; attempt++ {
		if err := l.Wait(ctx); err != nil {
			return err
		}
		err := fn(ctx)
		var re *RetryableError
		if err == nil || !errors.As(err, &re) {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		delay := re.RetryAfter
		if delay <= 0 {
			backoff := l.opts.BaseDelay << (attempt - 1)
			delay = backoff/2 + time.Duration(rand.Int64N(int64(backoff/2)+1))
		}
		if attempt >= l.opts.MaxAttempts || delay > l.opts.MaxWait {
			if re.RateLimited {
				// Fail this request now, but keep the cooldown so every other
				// request of the connection respects it too.
				if re.RetryAfter > 0 {
					l.Pause(re.RetryAfter)
				}
				return &RateLimitError{RetryAfter: re.RetryAfter, Err: re.Err}
			}
			return re.Err
		}
		// A rate limit pauses the whole connection; a transient failure only
		// delays this request.
		if re.RateLimited {
			l.Pause(delay)
		} else if err := l.opts.Sleep(ctx, delay); err != nil {
			return err
		}
	}
}

// ParseRetryAfter reads an HTTP Retry-After header (delta seconds or an
// HTTP date). It returns 0 when the header is absent or invalid.
func ParseRetryAfter(value string, now time.Time) time.Duration {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0
	}
	if secs, err := strconv.ParseFloat(value, 64); err == nil {
		if secs <= 0 || secs > 24*3600 {
			return 0
		}
		return time.Duration(secs * float64(time.Second))
	}
	if t, err := http.ParseTime(value); err == nil {
		if d := t.Sub(now); d > 0 {
			return d
		}
	}
	return 0
}
