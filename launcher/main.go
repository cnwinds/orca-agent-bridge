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

// 工作机按启动目录确认窗口属于哪个项目。
type launch struct {
	Args     []string `json:"args"`
	Cwd      string   `json:"cwd"`
	AgentDir string   `json:"agentDir,omitempty"`
}

// Pi 的数据目录。Orca 按账号设置它，聊天记录存到这里才会出现在历史会话中。
func agentDir() string {
	if dir := os.Getenv("PI_CODING_AGENT_DIR"); filepath.IsAbs(dir) {
		return filepath.Clean(dir)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".pi", "agent")
}

// 只允许原生 RPC。宿主附带的说明和扩展路径不读取、不执行，也不放入握手数据。
func piArgs(args []string) ([]string, error) {
	invalid := errors.New("设备桥不支持自定义工具或这种启动方式，请新建 Pi Chat")
	if len(args) < 2 || args[0] != "--mode" || args[1] != "rpc" {
		return nil, errors.New("中心模型只能在 Pi Chat 中使用。请在 Orca 设置的“以聊天或 CLI 打开”中把 Pi 改为聊天，再重新启动")
	}
	out := []string{"--mode", "rpc"}
	for i := 2; i < len(args); i++ {
		key, value, hasValue := strings.Cut(args[i], "=")
		switch key {
		case "--no-session", "--no-mcp", "--no-tools":
			if hasValue {
				return nil, invalid
			}
			out = append(out, key)
		case "--provider", "--model", "-m", "--thinking", "--session", "--fork", "--extension", "--skill", "--append-system-prompt":
			if !hasValue {
				i++
				if i >= len(args) {
					return nil, invalid
				}
				value = args[i]
			}
			if value == "" || strings.HasPrefix(value, "-") {
				return nil, invalid
			}
			if key != "--extension" && key != "--skill" && key != "--append-system-prompt" {
				out = append(out, key, value)
			}
		default:
			return nil, invalid
		}
	}
	return out, nil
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
	clean, err := piArgs(args)
	if err != nil {
		return err
	}
	cwd, err := os.Getwd()
	if err != nil {
		return errors.New("无法读取 Pi Chat 的启动目录，请在项目中新建会话")
	}
	data, err := json.Marshal(launch{clean, cwd, agentDir()})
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
		case "--orca-image":
			return shrinkImage(args[1:])
		case "--orca-capture":
			return captureCommand(args[1:])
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
