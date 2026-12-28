package main

import (
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"testing"
)

// TestReleaseVersionParity mechanically prevents release-version drift across
// Formula/tokenbar.rb, scripts/install.sh, and scripts/build-release.sh.
// (Regression guard: v0.8.0 shipped with scripts/install.sh still defaulting to 0.7.3.)
func TestReleaseVersionParity(t *testing.T) {
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("failed to locate test file path")
	}
	repoRoot := filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", ".."))

	extract := func(relPath, pattern string) string {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join(repoRoot, relPath))
		if err != nil {
			t.Fatalf("read %s: %v", relPath, err)
		}
		re := regexp.MustCompile(pattern)
		m := re.FindSubmatch(raw)
		if len(m) < 2 {
			t.Fatalf("%s did not match version pattern %s", relPath, pattern)
		}
		return string(m[1])
	}

	formulaVer := extract("Formula/tokenbar.rb", `(?m)^\s*version\s+"([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?)"`)
	installDefault := extract("scripts/install.sh", `(?m)^VERSION="\$\{TOKENBAR_VERSION:-([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?)\}"`)
	installDoc := extract("scripts/install.sh", `(?m)^#\s+TOKENBAR_VERSION\s+.*default:\s+([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?)`)
	buildDefault := extract("scripts/build-release.sh", `(?m)^\s*VERSION="([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?)"`)

	if installDefault != formulaVer {
		t.Fatalf("version drift: scripts/install.sh default=%q != Formula/tokenbar.rb version=%q", installDefault, formulaVer)
	}
	if installDoc != formulaVer {
		t.Fatalf("version drift: scripts/install.sh header doc=%q != Formula/tokenbar.rb version=%q", installDoc, formulaVer)
	}
	if buildDefault != formulaVer {
		t.Fatalf("version drift: scripts/build-release.sh fallback=%q != Formula/tokenbar.rb version=%q", buildDefault, formulaVer)
	}
}
