package main

import (
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"time"
)

// Only launched inside the same Windows restricted-token sandbox as PowerShell.
// The child never receives the launcher's stdout handle or a writable file path.
func captureCommand(args []string) error {
	failed := errors.New("命令输出收集失败")
	root := os.Getenv("SystemRoot")
	if runtime.GOOS != "windows" || !filepath.IsAbs(root) || len(args) != 1 {
		return failed
	}
	shell := filepath.Join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	cmd := exec.Command(shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", args[0])
	r, w, err := os.Pipe()
	if err != nil {
		return failed
	}
	defer r.Close()
	cmd.Stdout, cmd.Stderr = w, w
	err = cmd.Start()
	w.Close()
	if err != nil {
		return failed
	}

	// The sandbox passes output through a bounded broadcast channel. Combine
	// small console writes, and bound bursts even for multi-megabyte output.
	buf := make([]byte, 64*1024)
	hash := sha256.New()
	var size uint64
	for {
		n, err := io.ReadFull(r, buf)
		if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
			return failed
		}
		if n > 0 {
			if _, e := os.Stdout.Write(buf[:n]); e != nil {
				return failed
			}
			hash.Write(buf[:n])
			size += uint64(n)
		}
		if err != nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	code := 0
	if err := cmd.Wait(); err != nil {
		var exit *exec.ExitError
		if !errors.As(err, &exit) {
			return failed
		}
		code = exit.ExitCode()
	}
	// Fixed trailer is consumed by the bridge and never exposed to the model.
	trailer := binary.LittleEndian.AppendUint64(nil, size)
	if _, err := os.Stdout.Write(hash.Sum(trailer)); err != nil {
		return failed
	}
	os.Exit(code)
	return nil
}
