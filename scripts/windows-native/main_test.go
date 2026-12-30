//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestProfileFromLauncherBaseName(t *testing.T) {
	for _, item := range []struct {
		exeName string
		want    string
	}{
		{"WorkDaddyLauncher.exe", profileCN},
		{"workdaddylauncher.exe", profileCN},
		{"WorkDaddyAILauncher.exe", profileAI},
		{"CodeDaddyCNLauncher.exe", profileCodeCN},
		{"codedaddycnlauncher.exe", profileCodeCN},
		{"CodeDaddyLauncher.exe", profileCodeIntl},
		{"SomeOtherLauncher.exe", ""},
		{"WorkDaddyLauncher.EXE", profileCN},
	} {
		if got := profileFromLauncherBaseName(item.exeName); got != item.want {
			t.Errorf("launcher %q: got %q, want %q", item.exeName, got, item.want)
		}
	}
}

func TestReadProfilePrefersExplicitThenLauncherNameThenFile(t *testing.T) {
	// 文件名判定发生在读 profile-id.txt 之前：源码树里 profile-id.txt 恒为
	// workbuddy-cn，但双击 CodeDaddyCNLauncher.exe 必须认领 codebuddy-cn。
	// 这里用 --profile 显式参数锁定最高优先级，避免文件名覆盖调用方意图。
	root := t.TempDir()
	scripts := filepath.Join(root, "scripts")
	if err := os.MkdirAll(scripts, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(scripts, "profile-id.txt"), []byte("workbuddy-cn"), 0600); err != nil {
		t.Fatal(err)
	}
	// 显式 --profile 必须压过任何文件名/文件判定。
	args := os.Args
	defer func() { os.Args = args }()
	os.Args = []string{args[0], "--profile", "codebuddy-intl"}
	if got := readProfile(root); got != profileCodeIntl {
		t.Fatalf("explicit --profile ignored: got %q", got)
	}
	os.Args = args
	// profile-id.txt 仍作为无参数、无产品名启动器时的兜底。
	if got := readProfile(root); got != profileCN {
		t.Fatalf("profile-id.txt fallback broken: got %q", got)
	}
	// 产品启动器文件名必须压过 profile-id.txt（源码树里文件恒为 workbuddy-cn）。
	for _, item := range []struct {
		launcher string
		want     string
	}{
		{"CodeDaddyCNLauncher.exe", profileCodeCN},
		{"CodeDaddyLauncher.exe", profileCodeIntl},
		{"WorkDaddyLauncher.exe", profileCN},
		{"WorkDaddyAILauncher.exe", profileAI},
	} {
		if got := readProfileWithLauncher(root, item.launcher); got != item.want {
			t.Fatalf("launcher %q: got %q, want %q", item.launcher, got, item.want)
		}
	}
	if got := readProfileWithLauncher(root, "SomeOtherLauncher.exe"); got != profileCN {
		t.Fatalf("unknown launcher should fall back to profile-id.txt: got %q", got)
	}
}

func TestResolveAppDirNormalizesScriptsEntry(t *testing.T) {
	root := t.TempDir()
	scripts := filepath.Join(root, "scripts")
	if err := os.MkdirAll(scripts, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(scripts, "win-launcher.js"), []byte("//"), 0600); err != nil {
		t.Fatal(err)
	}
	// 发布包布局：EXE 与 scripts/ 同级。
	if got := resolveAppDir(root); !samePath(got, root) {
		t.Fatalf("packaged root changed: %q", got)
	}
	// build-windows-native.ps1 默认输出：EXE 落在 scripts/ 内，安装根应是父目录。
	if got := resolveAppDir(scripts); !samePath(got, root) {
		t.Fatalf("scripts entry not normalised to app root: %q", got)
	}
	// 既没有 scripts/win-launcher.js 也没有 win-launcher.js 时保持原样。
	other := t.TempDir()
	if got := resolveAppDir(other); !samePath(got, other) {
		t.Fatalf("unrelated dir rewritten: %q", got)
	}
}

func TestSourceTreeFallbackOnlyAppliesToCheckouts(t *testing.T) {
	if got := sourceTreeFallbackNode(t.TempDir()); got != "" {
		t.Fatalf("non-checkout must not fall back to a foreign runtime: %q", got)
	}
	checkout := t.TempDir()
	if err := os.MkdirAll(filepath.Join(checkout, ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	if !isSourceTree(checkout) {
		t.Fatal("checkout not detected")
	}
	stub := filepath.Join(checkout, "custom-node.exe")
	if err := os.WriteFile(stub, []byte("stub"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("WBSWITCH_NODE", stub)
	if got := sourceTreeFallbackNode(checkout); !samePath(got, stub) {
		t.Fatalf("explicit WBSWITCH_NODE ignored: %q", got)
	}
}

func TestSourceTreeFallbackFindsRealRuntime(t *testing.T) {
	checkout := t.TempDir()
	if err := os.MkdirAll(filepath.Join(checkout, ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("WBSWITCH_NODE", "")
	got := sourceTreeFallbackNode(checkout)
	if got == "" {
		t.Skip("本机没有托管 Node，也没有 PATH 里的 node.exe")
	}
	if !strings.HasSuffix(strings.ToLower(got), "node.exe") {
		t.Fatalf("fallback did not resolve a node.exe: %q", got)
	}
	if !pathExists(got) {
		t.Fatalf("fallback returned a missing path: %q", got)
	}
}

func TestVersionNameGreaterComparesNumerically(t *testing.T) {
	for _, item := range []struct {
		a, b string
		want bool
	}{
		{"22.23.4-6", "9.11.0", true},
		{"9.11.0", "22.23.4-6", false},
		{"22.23.4-6", "22.23.4-6", false},
		{"22.10.0", "22.9.0", true},
	} {
		if got := versionNameGreater(item.a, item.b); got != item.want {
			t.Errorf("%s > %s = %v, want %v", item.a, item.b, got, item.want)
		}
	}
}

func TestStartupFailureMessagesPreserveFailureCategory(t *testing.T) {
	for _, item := range []struct {
		code int
		text string
	}{
		{3, "调试端口"}, {11, "权限"}, {12, "身份"}, {13, "保留"},
		{14, "异常退出"}, {15, "更新"}, {4, "启动失败"},
	} {
		message := startupFailureMessage(item.code)
		if !strings.Contains(message, item.text) || !strings.Contains(message, "native-launcher.log") {
			t.Fatalf("code %d lost category or log location: %s", item.code, message)
		}
		if strings.Contains(message, "管理员身份重试") {
			t.Fatal("startup guidance must not request privilege escalation")
		}
	}
}

func TestProcessNameDiffersRequiresPositiveMismatch(t *testing.T) {
	for _, test := range []struct {
		name string
		want bool
	}{
		{"svchost.exe", true},
		{"System", true},
		{"node.exe", false},
		{"NODE.EXE", false},
		{"", false},
	} {
		if got := processNameDiffers(test.name, `C:\WorkDaddy\scripts\runtime\node\node.exe`); got != test.want {
			t.Errorf("name %q: unrelated=%v, want %v", test.name, got, test.want)
		}
	}
	if processNameDiffers("node.exe", "") {
		t.Fatal("missing expected identity must stay fail-closed")
	}
}

func TestExactInspectionStillRejectsWrongPath(t *testing.T) {
	expectedPath := filepath.Join(t.TempDir(), filepath.Base(os.Args[0]))
	active, code, err := inspectExactProcess(os.Getpid(), expectedPath, "test")
	if active || code != exitIdentityMismatch || err == nil {
		t.Fatalf("wrong executable path accepted: active=%v code=%d err=%v", active, code, err)
	}
}

func TestProtectedMatchingProcessStillFailsClosed(t *testing.T) {
	active, code, err := inspectExactProcess(4, `C:\Windows\System32\System`, "test")
	if active || code != exitAccessDenied || err == nil {
		t.Fatalf("protected matching name accepted: active=%v code=%d err=%v", active, code, err)
	}
}

func TestLifecycleIgnoresRecycledSystemPID(t *testing.T) {
	// PID 4 is the protected System process, never a WorkDaddy Node process.
	// Exercise the real Windows access-denied inspection without terminating it.
	t.Setenv("APPDATA", t.TempDir())
	appDir := t.TempDir()
	dir, err := dataDir(profileCN)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{
		"watchdog.pid":          "4",
		".daemon.lock":          `{"pid":4}`,
		"account-data-sentinel": "preserve",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if code := stopLifecycle(profileCN, appDir, false); code != 0 {
		t.Fatalf("stale PID for protected unrelated process blocks cleanup: %d", code)
	}
	for _, name := range []string{"watchdog.pid", ".daemon.lock"} {
		if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Fatalf("stale %s remains: %v", name, err)
		}
	}
	if data, err := os.ReadFile(filepath.Join(dir, "account-data-sentinel")); err != nil || string(data) != "preserve" {
		t.Fatalf("unrelated data changed: %v", err)
	}
	if records, err := enumerateProcesses(); err != nil {
		t.Fatal(err)
	} else {
		for _, record := range records {
			if record.PID == 4 {
				return
			}
		}
		t.Fatal("System process disappeared")
	}
}

func TestLifecycleIgnoresRecycledReadablePID(t *testing.T) {
	t.Setenv("APPDATA", t.TempDir())
	dir, err := dataDir(profileCodeCN)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	// The test executable has a readable path but is not bundled Node.
	if err := os.WriteFile(filepath.Join(dir, ".daemon.lock"), []byte(fmt.Sprintf(`{"pid":%d}`, os.Getpid())), 0600); err != nil {
		t.Fatal(err)
	}
	if code := stopLifecycle(profileCodeCN, t.TempDir(), false); code != 0 {
		t.Fatalf("recycled PID for unrelated readable process blocks cleanup: %d", code)
	}
	if _, err := os.Stat(filepath.Join(dir, ".daemon.lock")); !os.IsNotExist(err) {
		t.Fatalf("stale lock remains: %v", err)
	}
}

func TestStandaloneWindowPrefsRememberSizeAndMaximized(t *testing.T) {
	t.Setenv("APPDATA", t.TempDir())
	if _, _, ok := loadStandaloneWindowSize(profileCN); ok {
		t.Fatal("missing window-size.json should fall back to default size")
	}
	if _, ok := loadStandaloneWindowPrefs(profileCN); ok {
		t.Fatal("missing window-size.json should not report saved prefs")
	}
	updateStandaloneWindowPrefs(profileCN, func(prefs *standaloneWindowPrefs) {
		prefs.Width, prefs.Height, prefs.Maximized = 980, 720, false
	})
	if w, h, ok := loadStandaloneWindowSize(profileCN); !ok || w != 980 || h != 720 {
		t.Fatalf("saved size not loaded: %d x %d ok=%v", w, h, ok)
	}
	if prefs, ok := loadStandaloneWindowPrefs(profileCN); !ok || prefs.Maximized {
		t.Fatalf("normal window should not be maximized: %+v ok=%v", prefs, ok)
	}

	// 只改最大化标记时保留上次的普通尺寸，最大化关闭后下次还原仍回到该尺寸
	saveStandaloneWindowMaximized(profileCN, true)
	prefs, ok := loadStandaloneWindowPrefs(profileCN)
	if !ok || !prefs.Maximized || prefs.Width != 980 || prefs.Height != 720 {
		t.Fatalf("maximized state lost normal size: %+v ok=%v", prefs, ok)
	}
	if w, h, ok := loadStandaloneWindowSize(profileCN); !ok || w != 980 || h != 720 {
		t.Fatalf("normal size changed while maximizing: %d x %d ok=%v", w, h, ok)
	}

	// 普通尺寸更新时清除最大化标记
	updateStandaloneWindowPrefs(profileCN, func(prefs *standaloneWindowPrefs) {
		prefs.Width, prefs.Height, prefs.Maximized = 1040, 780, false
	})
	prefs, ok = loadStandaloneWindowPrefs(profileCN)
	if !ok || prefs.Maximized || prefs.Width != 1040 || prefs.Height != 780 {
		t.Fatalf("restore should clear maximized and persist new size: %+v ok=%v", prefs, ok)
	}

	// 各产品数据目录隔离，最大化状态不串号
	if _, ok := loadStandaloneWindowPrefs(profileAI); ok {
		t.Fatal("profile AI should not inherit CN window prefs")
	}

	// 损坏文件与非法尺寸不应把异常尺寸带入启动参数
	file := standaloneWindowSizeFile(profileCN)
	if err := os.WriteFile(file, []byte(`{"width":99999,"height":100,"maximized":true}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, ok := loadStandaloneWindowSize(profileCN); ok {
		t.Fatal("invalid saved size should fall back to default")
	}
	if prefs, ok := loadStandaloneWindowPrefs(profileCN); !ok || !prefs.Maximized {
		t.Fatalf("maximized flag should survive invalid size: %+v ok=%v", prefs, ok)
	}
	if err := os.WriteFile(file, []byte(`not-json`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, ok := loadStandaloneWindowPrefs(profileCN); ok {
		t.Fatal("corrupt window-size.json should not report saved prefs")
	}
	saveStandaloneWindowMaximized(profileCN, true)
	if prefs, ok := loadStandaloneWindowPrefs(profileCN); !ok || !prefs.Maximized || prefs.Width != 0 {
		t.Fatalf("maximize-only write on corrupt file should recover with default size: %+v ok=%v", prefs, ok)
	}
}

func TestWithinInstallRoot(t *testing.T) {
	root := `C:\Users\Administrator\AppData\Local\Programs\WorkBuddy`
	cases := []struct {
		dir  string
		want bool
	}{
		{root, true},
		{root + `\`, true},
		{root + `\versions\5.13.2`, true},
		{root + `\versions\5.14.0`, true},
		{`c:\users\administrator\appdata\local\programs\workbuddy\versions\5.13.2`, true},
		{root + `-Other`, false},
		{`C:\Users\Administrator\AppData\Local\Programs\WorkBuddyCN`, false},
		{`C:\Other\versions\5.13.2`, false},
	}
	for _, item := range cases {
		if got := withinInstallRoot(item.dir, root); got != item.want {
			t.Errorf("withinInstallRoot(%q, %q) = %v, want %v", item.dir, root, got, item.want)
		}
	}
}

func TestDataDirHonorsDataDirOverride(t *testing.T) {
	root := t.TempDir()
	t.Setenv("APPDATA", `C:\Users\example\AppData\Roaming`)
	t.Setenv("WBSWITCH_DATA_DIR", root)
	for _, profile := range []string{profileCN, profileAI, profileCodeCN, profileCodeIntl} {
		got, err := dataDir(profile)
		if err != nil {
			t.Fatalf("dataDir(%s) error: %v", profile, err)
		}
		if got != filepath.Clean(root) {
			t.Fatalf("dataDir(%s) = %q, want %q", profile, got, filepath.Clean(root))
		}
	}
	t.Setenv("WBSWITCH_DATA_DIR", "relative-path")
	if _, err := dataDir(profileCN); err == nil {
		t.Fatal("relative WBSWITCH_DATA_DIR must be rejected")
	}
}

func TestPanelNavigationURLCarriesTicket(t *testing.T) {
	dir := t.TempDir()
	base := "http://127.0.0.1:47832/panel"
	// 票据文件还没写入时保持原地址 兼容旧版守护进程。
	if got := panelNavigationURL(dir, base); got != base {
		t.Fatalf("missing ticket should keep base url: %q", got)
	}
	if err := os.WriteFile(filepath.Join(dir, ".panel-ticket"), []byte("a1b2c3d4\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if got := readPanelTicket(dir); got != "a1b2c3d4" {
		t.Fatalf("readPanelTicket = %q", got)
	}
	// 守护进程的 /panel 只接受启动器带来的票据 少带或带错都会落 403 提示页。
	if got := panelNavigationURL(dir, base); got != base+"?ticket=a1b2c3d4" {
		t.Fatalf("panelNavigationURL = %q", got)
	}
}
