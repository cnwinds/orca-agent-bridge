// Orca 自定义命令。各原生窗口使用独立协议，启动参数不交给中心执行。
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
	"regexp"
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
	AgyVersion  string
	Both        bool
	Windows     []string
}
type localConfig struct {
	Binary string
	Direct bool
}

func read(path string, target any) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, 65537))
	if err != nil || len(data) > 65536 || json.Unmarshal(data, target) != nil {
		return errors.New("启动信息损坏，请在个人设备桥中重新准备启动器")
	}
	return nil
}

// 只有 Orca 的短时目录探测使用此参数组合，不能用该连接开始会话。
func catalogProbe(args []string) bool {
	tail := []string{"-c", "project_root_markers=[]", "-c", "approval_policy=on-request", "-c", "features.plugins=false", "app-server"}
	return len(args) >= len(tail) && slices.Equal(args[len(args)-len(tail):], tail)
}

func remote(r route, prefix string) error {
	if r.Port < 1024 || r.Port > 65535 || len(r.Token) != 43 || time.Now().UnixMilli() >= r.Expires {
		return errors.New("原生会话授权已失效，请在设备桥中重新授权")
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
		return errors.New("无法连接已授权的工作机插件，请撤销后重试")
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
		return errors.New("原生会话连接已断开")
	}
	return nil
}

// Orca 在临时目录探测登录与模型。插件在第一条 prompt 前核验 session/new 的实际项目。
// 探测标志不会转发到中心，也不会作为授权依据。
func antigravity(dir string, args []string) error {
	var r route
	if read(filepath.Join(dir, "route.json"), &r) != nil || !regexp.MustCompile("^[0-9]+[.][0-9]+[.][0-9]+([-+][a-zA-Z0-9.+-]+)?$").MatchString(r.AgyVersion) || time.Now().UnixMilli() >= r.Expires {
		return errors.New("请在个人设备桥中授权 Antigravity 原生会话")
	}
	if len(args) == 1 && args[0] == "--version" {
		fmt.Println(r.AgyVersion)
		return nil
	}
	if len(args) < 1 || args[0] != "acp" {
		return errors.New("设备桥只接受 Antigravity ACP 会话")
	}
	prefix := "agy "
	for i := 1; i < len(args); i++ {
		switch args[i] {
		case "--dangerously-skip-permissions":
			prefix = "agy-full "
		// Orca 还会传入 chat-scratch。仅消费参数，不向中心或工作机执行器授予额外目录权限。
		case "--gemini-dir", "--app-data-dir", "--add-dir":
			i++
			if i >= len(args) || args[i] == "" {
				return errors.New("Antigravity 探测目录无效")
			}
		case "--disable-telemetry":
		default:
			return errors.New("设备桥不支持此 Antigravity 启动参数或额外目录")
		}
	}
	return remote(r, prefix)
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

func nativeChat(dir, agent string, args []string) error {
	// Orca 仅在 Cursor 会话前添加 --trust。它不改变设备桥在工作机上的执行权限。
	if agent == "cursor" && len(args) > 0 && args[0] == "--trust" {
		args = args[1:]
	}
	if slices.Equal(args, []string{"--version"}) || slices.Equal(args, []string{"-v"}) {
		if agent == "pi" {
			fmt.Println("1.8.0")
		} else {
			fmt.Println("2026.12.04-3564be9")
		}
		return nil
	}
	var r route
	if read(filepath.Join(dir, "route.json"), &r) != nil || !slices.Contains(r.Windows, agent) {
		return errors.New("中心模型尚未就绪，请检查设备桥连接和设备权限")
	}
	if agent == "pi" {
		clean, probe, err := piArgs(args)
		if err != nil {
			return err
		}
		if !probe && !sameProject(r.Workspace) {
			return errors.New("Pi Chat 不在当前项目，请切回对应项目新建会话")
		}
		args = clean
	} else if !slices.Equal(args, []string{"--disable-auto-update", "acp"}) && !slices.Equal(args, []string{"acp"}) {
		return errors.New("设备桥仅支持 Cursor Chat")
	}
	// Cursor 在临时目录查询模型，在 session/new 时再由工作机核实项目。
	data, err := json.Marshal(args)
	if err != nil || len(data) > 16000 {
		return errors.New("原生会话启动参数无效")
	}
	return remote(r, agent+" "+string(data)+" ")
}

func run() error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	dir := filepath.Dir(exe)
	args := os.Args[1:]
	if len(args) > 0 && (args[0] == "--orca-pi" || args[0] == "--orca-cursor") {
		return nativeChat(dir, strings.TrimPrefix(args[0], "--orca-"), args[1:])
	}
	if len(args) > 0 && args[0] == "--orca-antigravity" {
		return antigravity(dir, args[1:])
	}
	// 此前缀表明命令依赖项目目录。它属于启动器，不能传给本机 Codex。
	if len(args) > 0 && args[0] == "--orca-workspace" {
		args = args[1:]
	}
	// Orca 的真实调用末尾是 app-server。CLI、版本检查和未授权项目沿用本地执行器。
	if len(args) > 0 && args[len(args)-1] == "app-server" {
		var r route
		err = read(filepath.Join(dir, "route.json"), &r)
		if err == nil && r.Windows != nil && !slices.Contains(r.Windows, "codex") {
			return errors.New("中心未提供 Codex，请在对应的智能体窗口中使用模型")
		}
		if err == nil && (r.AgyVersion == "" || r.Both) {
			project, e1 := os.Stat(r.Workspace)
			cwd, e2 := os.Stat(".")
			if e1 != nil || e2 != nil || !filepath.IsAbs(r.Workspace) {
				return errors.New("无法核对授权项目，请重新授权")
			}
			if os.SameFile(project, cwd) {
				if catalogProbe(args) {
					return remote(r, "catalog ")
				}
				return remote(r, "")
			}
		} else if err != nil && !os.IsNotExist(err) {
			return errors.New("无法读取工作机授权，请重新准备启动器")
		}
	}
	var local localConfig
	if read(filepath.Join(dir, "local.json"), &local) != nil || !filepath.IsAbs(local.Binary) {
		return errors.New("未配置本机执行器，请在个人设备桥中准备启动器")
	}
	if local.Direct && len(args) > 0 && args[len(args)-1] == "app-server" {
		return errors.New("当前项目尚未接入中心，请等待同步完成后新建 Chat。使用本机账号请先断开中心")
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
