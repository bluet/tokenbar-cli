package protocol

import (
	"errors"
	"net"
	"net/url"
	"strings"
)

// NormalizeOTKAudience normalizes an origin, URL, or host string into the bare lowercase host
// expected by POST /tokens (e.g. "https://bar.tokenbar.io/login" -> "bar.tokenbar.io").
// Non-default ports (e.g. "http://127.0.0.1:8787") are preserved so local dev/tests match cleanly;
// default 80/443 ports are stripped.
func NormalizeOTKAudience(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", errors.New("empty OTK audience")
	}
	if !strings.Contains(s, "://") {
		s = "https://" + s
	}
	u, err := url.Parse(s)
	if err != nil {
		return "", err
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" {
		return "", errors.New("invalid OTK audience: missing host")
	}
	port := u.Port()
	if port != "" && port != "443" && port != "80" {
		return net.JoinHostPort(host, port), nil
	}
	return host, nil
}
