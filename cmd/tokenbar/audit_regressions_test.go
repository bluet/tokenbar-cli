package main

import (
	"os"
	"runtime"
	"testing"
)

func TestDevNullIsNotInteractiveTTY(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX /dev/null test")
	}
	f, err := os.OpenFile(os.DevNull, os.O_RDWR, 0)
	if err != nil {
		t.Fatalf("open %s: %v", os.DevNull, err)
	}
	defer f.Close()

	if isWriterTTY(f) {
		t.Fatalf("isWriterTTY(%s) returned true; /dev/null is a character device but NOT a TTY", os.DevNull)
	}
	if isReaderTTY(f) {
		t.Fatalf("isReaderTTY(%s) returned true; /dev/null is a character device but NOT a TTY", os.DevNull)
	}
}
