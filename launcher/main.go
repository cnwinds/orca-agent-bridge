// Orca 自定义命令。Pi Chat 接入中心，其余调用一律交给本机执行器。
package main

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

type route struct {
	Workspace   string
	Port        int
	Certificate string
	Token       string
	Expires     int64
	Windows     []string
}
type localConfig struct {
	Binary string
}

func read(path string, target any) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, 65537))
	if err != nil || len(data) > 65536 || json.Unmarshal(data, target) != nil {
		return errors.New("启动信息损坏，请在个人设备桥中重新连接中心")
	}
	return nil
}

func remote(r route, prefix string) error {
	if r.Port < 1024 || r.Port > 65535 || len(r.Token) != 43 || time.Now().UnixMilli() >= r.Expires {
		return errors.New("中心连接已失效，请在个人设备桥中重新连接")
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM([]byte(r.Certificate)) {
		return errors.New("工作机证书无效")
	}
	d := net.Dialer{Timeout: 5 * time.Second}
	connection, err := tls.DialWithDialer(&d, "tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(r.Port)), &tls.Config{
		RootCAs: pool, ServerName: "127.0.0.1", MinVersion: tls.VersionTLS13,
	})
	if err != nil {
		return errors.New("无法连接个人设备桥，请确认插件已启用")
	}
	defer connection.Close()
	connection.SetDeadline(time.Now().Add(5 * time.Second))
	header := prefix + r.Token
	if _, err = io.WriteString(connection, header+"\n"); err != nil {
		return errors.New("工作机认证失败")
	}
	var ack [3]byte
	if _, err = io.ReadFull(connection, ack[:]); err != nil || !bytes.Equal(ack[:], []byte("OK\n")) {
		return errors.New("工作机未接受此次连接")
	}
	connection.SetDeadline(time.Time{})
	done := make(chan error, 2)
	go func() { _, e := io.Copy(connection, os.Stdin); done <- e }()
	go func() { _, e := io.Copy(os.Stdout, connection); done <- e }()
	if <-done != nil {
		return errors.New("与个人设备桥的连接已断开")
	}
	return nil
}

func sameProject(workspace string) bool {
	if !filepath.IsAbs(workspace) {
		return false
	}
	project, e1 := os.Stat(workspace)
	cwd, e2 := os.Stat(".")
	return e1 == nil && e2 == nil && os.SameFile(project, cwd)
}

// 只允许原生 RPC。宿主附带的说明和扩展路径不读取、不执行，也不放入握手数据。
func piArgs(args []string) ([]string, bool, error) {
	invalid := errors.New("设备桥仅支持新建 Pi Chat，请勿恢复本机历史或传入自定义工具")
	if len(args) < 2 || args[0] != "--mode" || args[1] != "rpc" {
		return nil, false, invalid
	}
	probe := false
	out := []string{"--mode", "rpc"}
	for i := 2; i < len(args); i++ {
		key, value, hasValue := strings.Cut(args[i], "=")
		switch key {
		case "--no-session", "--no-mcp", "--no-tools":
			if hasValue {
				return nil, false, invalid
			}
			if key == "--no-session" {
				probe = true
			}
			out = append(out, key)
		case "--provider", "--model", "-m", "--thinking", "--extension", "--skill", "--append-system-prompt":
			if !hasValue {
				i++
				if i >= len(args) {
					return nil, false, invalid
				}
				value = args[i]
			}
			if value == "" || strings.HasPrefix(value, "-") {
				return nil, false, invalid
			}
			if key != "--extension" && key != "--skill" && key != "--append-system-prompt" {
				out = append(out, key, value)
			}
		default:
			return nil, false, invalid
		}
	}
	return out, probe, nil
}

func piChat(dir string, args []string) error {
	if slices.Equal(args, []string{"--version"}) || slices.Equal(args, []string{"-v"}) {
		fmt.Println("1.8.0")
		return nil
	}
	var r route
	if read(filepath.Join(dir, "route.json"), &r) != nil || !slices.Contains(r.Windows, "pi") {
		return errors.New("中心模型尚未就绪，请检查设备桥连接和设备权限")
	}
	clean, probe, err := piArgs(args)
	if err != nil {
		return err
	}
	// 目录探测在临时目录运行，不会启动会话。
	if !probe && !sameProject(r.Workspace) {
		return errors.New("Pi Chat 不在当前项目，请切回对应项目新建会话")
	}
	data, err := json.Marshal(clean)
	if err != nil || len(data) > 16000 {
		return errors.New("Pi Chat 启动参数无效")
	}
	return remote(r, "pi "+string(data)+" ")
}
func run() error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	dir := filepath.Dir(exe)
	args := os.Args[1:]
	if len(args) > 0 {
		switch args[0] {
		case "--orca-pi":
			return piChat(dir, args[1:])
		case "--orca-cursor", "--orca-antigravity":
			return errors.New("中心模型已移到 Pi Chat。请在 Orca 设置中恢复此智能体的 Command")
		case "--orca-workspace":
			// 旧版本写入的前缀，不能传给本机 Codex。
			args = args[1:]
		}
	}
	var local localConfig
	if read(filepath.Join(dir, "local.json"), &local) != nil || !filepath.IsAbs(local.Binary) {
		return errors.New("未配置本机执行器，请打开个人设备桥完成准备")
	}
	self, e1 := os.Stat(exe)
	actual, e2 := os.Stat(local.Binary)
	if e1 != nil || e2 != nil || os.SameFile(self, actual) {
		return errors.New("本机 Codex 执行器不可用")
	}
	cmd := exec.Command(local.Binary, args...)
	cmd.Stdout = os.Stdout
	cmd.Stdin = os.Stdin
	cmd.Stderr = os.Stderr
	err = cmd.Run()
	if exit, ok := err.(*exec.ExitError); ok {
		os.Exit(exit.ExitCode())
	}
	return err
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "个人设备桥", err)
		os.Exit(1)
	}
}
