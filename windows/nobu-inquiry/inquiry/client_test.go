package inquiry

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func fakeClient(f roundTripFunc) *Client {
	c := NewClient()
	c.http.Transport = f
	return c
}
func response(status int, body string) *http.Response {
	return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}
}

func TestUUID(t *testing.T) {
	for _, input := range []string{"21C9084C-5D37-4BC5-8697-9C2A5E4E3EAE", " 21c9084c5d374bc586979c2a5e4e3eae "} {
		got, err := NormalizeUUID(input)
		if err != nil || got != "21c9084c5d374bc586979c2a5e4e3eae" {
			t.Fatalf("%q: %q %v", input, got, err)
		}
	}
	for _, input := range []string{"", "bad", "21c9084c-5d374bc586979c2a5e4e3eae", strings.Repeat("0", 33), strings.Repeat("g", 32), "21c9084c5d374bc586979c2a5e4e3eae/extra"} {
		if _, err := NormalizeUUID(input); err == nil {
			t.Fatalf("accepted %q", input)
		}
	}
}

func TestFixedGETAndCurl(t *testing.T) {
	for _, tc := range []struct {
		input string
		uuid  string
	}{
		{"21C9084C-5D37-4BC5-8697-9C2A5E4E3EAE", "21c9084c-5d37-4bc5-8697-9c2a5e4e3eae"},
		{"21c9084c5d374bc586979c2a5e4e3eae", "21c9084c-5d37-4bc5-8697-9c2a5e4e3eae"},
		{"c310ef5b-fedc-4932-a738-d80c2c6c5047", "c310ef5b-fedc-4932-a738-d80c2c6c5047"},
		{"c310ef5bfedc4932a738d80c2c6c5047", "c310ef5b-fedc-4932-a738-d80c2c6c5047"},
	} {
		t.Run(tc.input, func(t *testing.T) {
			count := 0
			c := fakeClient(func(r *http.Request) (*http.Response, error) {
				count++
				if r.Method != "GET" || r.URL.String() != BaseURL+tc.uuid || r.Header.Get("X-Partner-Id") != PartnerID || r.Body != nil || r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" {
					t.Fatalf("unexpected request: %v", r)
				}
				return response(200, `{"data":{"network_data":{"amount":{"value":"0.00"},"latestTransactionStatus":"03","transactionStatusDesc":"Pending"}}}`), nil
			})
			if _, err := c.Inquire(context.Background(), "bad"); err == nil || count != 0 {
				t.Fatal("invalid UUID requested")
			}
			got, err := c.Inquire(context.Background(), tc.input)
			if err != nil || count != 1 || !strings.Contains(got.Display(), `"03"`) || !strings.Contains(got.Display(), `"0.00"`) {
				t.Fatalf("%+v %v count=%d", got, err, count)
			}
			curl, err := Curl(tc.input)
			if err != nil || curl != `curl.exe --request GET "http://35.240.247.180:6666/nobu/inquiry-status/`+tc.uuid+`" --header "X-Partner-Id: 5e9b0de6328fc22463c0c38f7b58063c"` {
				t.Fatalf("%q %v", curl, err)
			}
		})
	}
}

func TestResponses(t *testing.T) {
	for _, tc := range []struct {
		status int
		body   string
	}{{502, "upstream error"}, {200, ""}, {403, "<b>Forbidden</b>"}, {200, "null"}, {200, "\"hello\""}, {200, `{"large":9007199254740993,"amount":"0.00"}`}} {
		c := fakeClient(func(*http.Request) (*http.Response, error) { return response(tc.status, tc.body), nil })
		got, err := c.Inquire(context.Background(), strings.Repeat("a", 32))
		if err != nil || got.StatusCode != tc.status || got.Body != tc.body {
			t.Fatalf("%+v %v", got, err)
		}
		if !strings.HasPrefix(got.Display(), "HTTP ") {
			t.Fatal("HTTP status missing")
		}
		if tc.body != "" && !strings.Contains(got.Display(), strings.TrimSpace(tc.body)) && !strings.Contains(got.Display(), "9007199254740993") {
			t.Fatalf("body lost: %s", got.Display())
		}
	}
}

func TestResponseLimit(t *testing.T) {
	for _, size := range []int{MaxResponseBytes, MaxResponseBytes + 1} {
		c := fakeClient(func(*http.Request) (*http.Response, error) { return response(200, strings.Repeat("x", size)), nil })
		got, err := c.Inquire(context.Background(), strings.Repeat("a", 32))
		if size == MaxResponseBytes {
			if err != nil || len(got.Body) != size {
				t.Fatal("exact limit rejected")
			}
		} else if err == nil || !strings.Contains(err.Error(), "1 MiB") || got.Body != "" {
			t.Fatal("oversized body not rejected")
		}
	}
}

type failingBody struct{}

func (failingBody) Read([]byte) (int, error) { return 0, errors.New("mock read failure") }
func (failingBody) Close() error             { return nil }
func TestFailuresNeverRetry(t *testing.T) {
	for _, failure := range []error{errors.New("mock failure"), context.DeadlineExceeded, context.Canceled} {
		count := 0
		c := fakeClient(func(*http.Request) (*http.Response, error) { count++; return nil, failure })
		_, err := c.Inquire(context.Background(), strings.Repeat("a", 32))
		if err == nil || !strings.Contains(err.Error(), "belum diketahui") || count != 1 {
			t.Fatalf("%v count=%d", err, count)
		}
	}
	c := fakeClient(func(*http.Request) (*http.Response, error) {
		r := response(200, "")
		r.Body = failingBody{}
		return r, nil
	})
	if _, err := c.Inquire(context.Background(), strings.Repeat("a", 32)); err == nil {
		t.Fatal("read failure hidden")
	}
}

func TestRedirectNotFollowed(t *testing.T) {
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.Header().Set("Location", "/must-not-follow")
		w.WriteHeader(302)
		io.WriteString(w, "redirect response")
	}))
	defer server.Close()
	c := NewClient()
	base := c.http.Transport
	c.http.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		clone := r.Clone(r.Context())
		url := *r.URL
		clone.URL = &url
		clone.URL.Scheme = "http"
		clone.URL.Host = strings.TrimPrefix(server.URL, "http://")
		return base.RoundTrip(clone)
	})
	got, err := c.Inquire(context.Background(), strings.Repeat("a", 32))
	if err != nil || got.StatusCode != 302 || calls != 1 || got.Body != "redirect response" {
		t.Fatalf("%+v %v calls=%d", got, err, calls)
	}
}

func TestTimeoutDuringBodyRead(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer server.Close()
	c := NewClient()
	c.http.Timeout = 50 * time.Millisecond
	base := c.http.Transport
	c.http.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		clone := r.Clone(r.Context())
		url := *r.URL
		clone.URL = &url
		clone.URL.Host = strings.TrimPrefix(server.URL, "http://")
		return base.RoundTrip(clone)
	})
	if _, err := c.Inquire(context.Background(), strings.Repeat("a", 32)); err == nil || !strings.Contains(err.Error(), "batas waktu") {
		t.Fatalf("%v", err)
	}
}

// The request targets port 6666; dialing is redirected to an isolated loopback fixture.
func TestNativeTransportPort6666(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("local listener unavailable: %v", err)
	}
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/nobu/inquiry-status/c310ef5b-fedc-4932-a738-d80c2c6c5047" || r.Header.Get("X-Partner-Id") != PartnerID || r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" {
			t.Errorf("unexpected request: %v", r)
		}
		io.WriteString(w, "local port 6666 OK")
	}))
	server.Listener.Close()
	server.Listener = listener
	server.Start()
	defer server.Close()
	c := NewClient()
	transport := c.http.Transport.(*http.Transport)
	transport.Proxy = nil
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		if address != "35.240.247.180:6666" {
			t.Fatalf("unexpected address %s", address)
		}
		return (&net.Dialer{}).DialContext(ctx, "tcp", listener.Addr().String())
	}
	for _, input := range []string{"c310ef5b-fedc-4932-a738-d80c2c6c5047", "c310ef5bfedc4932a738d80c2c6c5047"} {
		got, err := c.Inquire(context.Background(), input)
		if err != nil || got.Body != "local port 6666 OK" {
			t.Fatalf("%q: %+v %v", input, got, err)
		}
	}
}
