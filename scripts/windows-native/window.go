//go:build windows

package main

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/jchv/go-webview2"
)

var (
	shell32                                     = syscall.NewLazyDLL("shell32.dll")
	shcore                                      = syscall.NewLazyDLL("shcore.dll")
	dwmapi                                      = syscall.NewLazyDLL("dwmapi.dll")
	procDwmSetWindowAttribute                   = dwmapi.NewProc("DwmSetWindowAttribute")
	procRegOpenKeyExW                           = advapi32.NewProc("RegOpenKeyExW")
	procRegQueryValueExW                        = advapi32.NewProc("RegQueryValueExW")
	procRegCloseKey                             = advapi32.NewProc("RegCloseKey")
	procSetCurrentProcessExplicitAppUserModelID = shell32.NewProc("SetCurrentProcessExplicitAppUserModelID")
	procExtractIconExW                          = shell32.NewProc("ExtractIconExW")
	procFindWindowW                             = user32.NewProc("FindWindowW")
	procFindWindowExW                           = user32.NewProc("FindWindowExW")
	procGetWindowTextW                          = user32.NewProc("GetWindowTextW")
	procShowWindow                              = user32.NewProc("ShowWindow")
	procSetForegroundWindow                     = user32.NewProc("SetForegroundWindow")
	procSetWindowPos                            = user32.NewProc("SetWindowPos")
	procSendMessageW                            = user32.NewProc("SendMessageW")
	procIsIconic                                = user32.NewProc("IsIconic")
	procIsZoomed                                = user32.NewProc("IsZoomed")
	procSetProcessDpiAwarenessContext           = user32.NewProc("SetProcessDpiAwarenessContext")
	procSetProcessDpiAwareness                  = shcore.NewProc("SetProcessDpiAwareness")
	procGetDpiForSystem                         = user32.NewProc("GetDpiForSystem")
	procGetDpiForWindow                         = user32.NewProc("GetDpiForWindow")
	procSystemParametersInfoW                   = user32.NewProc("SystemParametersInfoW")
	procGetSystemMetrics                        = user32.NewProc("GetSystemMetrics")
	procGetWindowLongPtrW                       = user32.NewProc("GetWindowLongPtrW")
	procSetWindowLongPtrW                       = user32.NewProc("SetWindowLongPtrW")
	procCallWindowProcW                         = user32.NewProc("CallWindowProcW")
	procDefWindowProcW                          = user32.NewProc("DefWindowProcW")
	procGetWindowRect                           = user32.NewProc("GetWindowRect")
	procGetClientRect                           = user32.NewProc("GetClientRect")
	procClientToScreen                          = user32.NewProc("ClientToScreen")
	procMonitorFromWindow                       = user32.NewProc("MonitorFromWindow")
	procGetMonitorInfoW                         = user32.NewProc("GetMonitorInfoW")
	procPostMessageW                            = user32.NewProc("PostMessageW")
	procReleaseCapture                          = user32.NewProc("ReleaseCapture")
)

const (
	wmSetIcon       = 0x0080
	wmSize          = 0x0005
	wmClose         = 0x0010
	wmGetMinMaxInfo = 0x0024
	wmNcCalcSize    = 0x0083
	wmNcHitTest     = 0x0084
	wmNclButtonDown = 0x00A1
	wmDpiChanged    = 0x02E0
	wmExitSizeMove  = 0x0232
	wmSizeRestored  = 0
	wmSizeMinimized = 1
	iconSmall       = 0
	iconBig         = 1
	swShowNormal    = 1
	swMaximize      = 3
	swMinimize      = 6
	swRestore       = 9
	hwndTopmost     = ^uintptr(0) // -1
	hwndNoTopmost   = ^uintptr(1) // -2
	swpNoSize       = 0x0001
	swpNoMove       = 0x0002
	swpNoZOrder     = 0x0004
	swpNoActivate   = 0x0010
	swpFrameChanged = 0x0020
	swpShowWindow   = 0x0040
	htClient        = 1
	htCaption       = 2
	htLeft          = 10
	htRight         = 11
	htTop           = 12
	htTopLeft       = 13
	htTopRight      = 14
	htBottom        = 15
	htBottomLeft    = 16
	htBottomRight   = 17
	monitorNearest  = 2
	// 窗口标题栏配色：Windows 10 2004+ 支持深色标题栏，Windows 11 支持直接指定标题栏与文字颜色
	dwmwaUseImmersiveDarkMode       = 20
	dwmwaUseImmersiveDarkModeLegacy = 19
	dwmwaCaptionColor               = 35
	dwmwaTextColor                  = 36
	dwmwaColorDefault               = 0xFFFFFFFF
	gwlpWndProc                     = ^uintptr(3) // -4
	spiGetWorkArea                  = 0x0030
	smCxScreen                      = 0
	smCyScreen                      = 1
	// DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 是 -4，按进程级 DPI 感知处理缩放与跨屏
	dpiAwarenessPerMonitorV2 = ^uintptr(3) // -4

	// 独立应用默认窗口大小对齐 WorkBuddy 宿主窗口（逻辑 862x600，150% 缩放下为 1293x900 物理像素），
	// 按系统缩放换算成物理像素，屏幕工作区装不下时收窄到工作区，窗口可继续放大或最大化。
	standaloneWindowWidth  = 862
	standaloneWindowHeight = 600
	// 最小可拖拽尺寸：允许用户把窗口缩小到更紧凑的尺寸，面板内容随窗口大小自适应。
	standaloneMinWidth  = 520
	standaloneMinHeight = 460
	// 页面自绘标题栏高度与右侧按钮宽度（逻辑像素）：图钉 最小化 最大化 关闭四个按钮。
	standaloneTitlebarHeight      = 36
	standaloneTitlebarButtonWidth = 46
	standaloneTitlebarButtonCount = 4
	standaloneResizeBorder        = 6
)

type point struct {
	X int32
	Y int32
}

type minMaxInfo struct {
	Reserved     point
	MaxSize      point
	MaxPosition  point
	MinTrackSize point
	MaxTrackSize point
}

type windowRect struct {
	Left   int32
	Top    int32
	Right  int32
	Bottom int32
}

// ncCalcSizeParams 对应 NCCALCSIZE_PARAMS 的前三个 RECT 与位置字段，用于接管窗口客户区。
type ncCalcSizeParams struct {
	Rc         windowRect
	RcDest     windowRect
	RcExcluded windowRect
	Pos        point
}

type monitorInfo struct {
	Size    uint32
	Monitor windowRect
	Work    windowRect
	Flags   uint32
}

var (
	standaloneOriginalProc uintptr
	standaloneHookProc     = syscall.NewCallback(standaloneWndProc)
	// 自绘标题栏的窗口操作：页面按钮通过 wddWindowAction 调用，窗口过程在最大化状态变化时通知页面。
	standaloneWindowHandle   uintptr
	standaloneWindowEval     func(string)
	standaloneWindowDispatch func(func())
	standaloneWindowProfile  string
	standaloneWindowPinned   bool
	standaloneMaximizedSent  bool
	standaloneWindowReady    bool
	standaloneSizeSaveMu     sync.Mutex
	standaloneSizeSaveTimer  *time.Timer
)

// enablePerMonitorDPI 让进程按显示器感知 DPI：窗口尺寸、最小尺寸与网页渲染都按当前缩放比例换算，
// 不会在高分屏上被系统拉伸发糊，跨屏移动时也能重新换算。
func enablePerMonitorDPI() {
	if err := procSetProcessDpiAwarenessContext.Find(); err == nil {
		if r, _, _ := procSetProcessDpiAwarenessContext.Call(dpiAwarenessPerMonitorV2); r != 0 {
			return
		}
	}
	if err := procSetProcessDpiAwareness.Find(); err == nil {
		procSetProcessDpiAwareness.Call(2) // PROCESS_PER_MONITOR_DPI_AWARE
	}
}

func currentSystemDPI() int32 {
	if err := procGetDpiForSystem.Find(); err == nil {
		if dpi, _, _ := procGetDpiForSystem.Call(); dpi >= 96 {
			return int32(dpi)
		}
	}
	return 96
}

func scaledStandaloneDimension(base int, dpi int32) int32 {
	if dpi < 96 {
		dpi = 96
	}
	return int32((int64(base)*int64(dpi) + 48) / 96)
}

func primaryWorkArea() windowRect {
	if err := procSystemParametersInfoW.Find(); err == nil {
		var rect windowRect
		if r, _, _ := procSystemParametersInfoW.Call(spiGetWorkArea, 0, uintptr(unsafe.Pointer(&rect)), 0); r != 0 && rect.Right > rect.Left && rect.Bottom > rect.Top {
			return rect
		}
	}
	w, _, _ := procGetSystemMetrics.Call(smCxScreen)
	h, _, _ := procGetSystemMetrics.Call(smCyScreen)
	return windowRect{Right: int32(w), Bottom: int32(h)}
}

// standaloneWindowPrefs 保存上次使用的窗口普通尺寸（逻辑 CSS 像素）与最大化状态。
// 最大化时保留上次的普通尺寸，还原与下次打开时回到该尺寸。
type standaloneWindowPrefs struct {
	Width     int  `json:"width"`
	Height    int  `json:"height"`
	Maximized bool `json:"maximized"`
}

// standaloneWindowSizeFile 返回保存上次窗口大小的文件路径（按产品数据目录隔离）。
func standaloneWindowSizeFile(profile string) string {
	if profile == "" {
		return ""
	}
	dir, err := dataDir(profile)
	if err != nil {
		return ""
	}
	return filepath.Join(dir, "window-size.json")
}

// loadStandaloneWindowPrefs 读取上次保存的窗口尺寸与最大化状态，尺寸缺失或非法时按默认尺寸处理。
func loadStandaloneWindowPrefs(profile string) (standaloneWindowPrefs, bool) {
	file := standaloneWindowSizeFile(profile)
	if file == "" {
		return standaloneWindowPrefs{}, false
	}
	standaloneSizeSaveMu.Lock()
	defer standaloneSizeSaveMu.Unlock()
	data, err := os.ReadFile(file)
	if err != nil {
		return standaloneWindowPrefs{}, false
	}
	var prefs standaloneWindowPrefs
	if json.Unmarshal(data, &prefs) != nil {
		return standaloneWindowPrefs{}, false
	}
	if prefs.Width < standaloneMinWidth || prefs.Height < standaloneMinHeight || prefs.Width > 10000 || prefs.Height > 10000 {
		prefs.Width, prefs.Height = 0, 0
	}
	return prefs, true
}

// loadStandaloneWindowSize 读取上次使用的窗口逻辑尺寸（CSS 像素），缺失或非法时返回 false 走默认尺寸。
func loadStandaloneWindowSize(profile string) (int, int, bool) {
	prefs, ok := loadStandaloneWindowPrefs(profile)
	if !ok || prefs.Width <= 0 || prefs.Height <= 0 {
		return 0, 0, false
	}
	return prefs.Width, prefs.Height, true
}

// updateStandaloneWindowPrefs 在锁内读写窗口偏好，避免防抖保存与关闭保存互相覆盖。
func updateStandaloneWindowPrefs(profile string, update func(*standaloneWindowPrefs)) {
	file := standaloneWindowSizeFile(profile)
	if file == "" || update == nil {
		return
	}
	standaloneSizeSaveMu.Lock()
	defer standaloneSizeSaveMu.Unlock()
	var prefs standaloneWindowPrefs
	if data, err := os.ReadFile(file); err == nil {
		_ = json.Unmarshal(data, &prefs)
	}
	update(&prefs)
	data, err := json.Marshal(prefs)
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(file), 0700)
	_ = os.WriteFile(file, data, 0600)
}

// saveStandaloneWindowSize 把当前普通窗口尺寸换算成逻辑像素保存并清除最大化标记；
// 最大化或最小化时不覆盖上次的普通尺寸。
func saveStandaloneWindowSize(profile string) {
	hwnd := standaloneWindowHandle
	if hwnd == 0 || profile == "" {
		return
	}
	if zoomed, _, _ := procIsZoomed.Call(hwnd); zoomed != 0 {
		return
	}
	if iconic, _, _ := procIsIconic.Call(hwnd); iconic != 0 {
		return
	}
	var cr windowRect
	if r, _, _ := procGetClientRect.Call(hwnd, uintptr(unsafe.Pointer(&cr))); r == 0 {
		return
	}
	dpi := windowDPI(hwnd)
	width := int(int64(cr.Right) * 96 / int64(dpi))
	height := int(int64(cr.Bottom) * 96 / int64(dpi))
	if width < standaloneMinWidth || height < standaloneMinHeight {
		return
	}
	updateStandaloneWindowPrefs(profile, func(prefs *standaloneWindowPrefs) {
		prefs.Width = width
		prefs.Height = height
		prefs.Maximized = false
	})
}

// saveStandaloneWindowMaximized 只更新最大化标记，保留上次普通窗口尺寸。
func saveStandaloneWindowMaximized(profile string, maximized bool) {
	if profile == "" {
		return
	}
	updateStandaloneWindowPrefs(profile, func(prefs *standaloneWindowPrefs) {
		prefs.Maximized = maximized
	})
}

// scheduleStandaloneWindowSizeSave 在窗口拖动缩放停止一小段时间后保存尺寸，避免拖动过程中频繁写盘。
func scheduleStandaloneWindowSizeSave() {
	standaloneSizeSaveMu.Lock()
	if standaloneSizeSaveTimer != nil {
		standaloneSizeSaveTimer.Stop()
	}
	standaloneSizeSaveTimer = time.AfterFunc(500*time.Millisecond, func() {
		saveStandaloneWindowSize(standaloneWindowProfile)
	})
	standaloneSizeSaveMu.Unlock()
}

// standaloneWindowBounds 优先用上次保存的窗口尺寸（按当前缩放换算），没有记录时用默认 862x600；
// 屏幕工作区装不下时收窄到工作区。
func standaloneWindowBounds(profile string) (width, height int32, work windowRect) {
	baseW, baseH := standaloneWindowWidth, standaloneWindowHeight
	if savedW, savedH, ok := loadStandaloneWindowSize(profile); ok {
		baseW, baseH = savedW, savedH
	}
	work = primaryWorkArea()
	dpi := currentSystemDPI()
	width = scaledStandaloneDimension(baseW, dpi)
	height = scaledStandaloneDimension(baseH, dpi)
	workW := work.Right - work.Left
	workH := work.Bottom - work.Top
	if minW := scaledStandaloneDimension(standaloneMinWidth, dpi); width < minW {
		width = minW
	}
	if minH := scaledStandaloneDimension(standaloneMinHeight, dpi); height < minH {
		height = minH
	}
	if workW > 0 && width > workW {
		width = workW
	}
	if workH > 0 && height > workH {
		height = workH
	}
	return width, height, work
}

func windowDPI(hwnd uintptr) int32 {
	if err := procGetDpiForWindow.Find(); err == nil && hwnd != 0 {
		if value, _, _ := procGetDpiForWindow.Call(hwnd); value >= 96 {
			return int32(value)
		}
	}
	return currentSystemDPI()
}

// monitorWorkArea 取窗口所在显示器的工作区（最大化时客户区对齐工作区 不超出屏幕）。
func monitorWorkArea(hwnd uintptr) windowRect {
	if err := procMonitorFromWindow.Find(); err == nil {
		if err := procGetMonitorInfoW.Find(); err == nil {
			monitor, _, _ := procMonitorFromWindow.Call(hwnd, monitorNearest)
			if monitor != 0 {
				var info monitorInfo
				info.Size = uint32(unsafe.Sizeof(info))
				if r, _, _ := procGetMonitorInfoW.Call(monitor, uintptr(unsafe.Pointer(&info))); r != 0 && info.Work.Right > info.Work.Left && info.Work.Bottom > info.Work.Top {
					return info.Work
				}
			}
		}
	}
	return primaryWorkArea()
}

// standaloneHitTest 让自绘标题栏保留系统窗口行为：边缘拖拽缩放、标题栏拖动与双击最大化，
// 右侧四个按钮区域交回页面接收点击，其余客户区正常交回 WebView。
func standaloneHitTest(hwnd, lParam uintptr) uintptr {
	x := int32(int16(lParam & 0xffff))
	y := int32(int16((lParam >> 16) & 0xffff))
	dpi := windowDPI(hwnd)
	zoomed, _, _ := procIsZoomed.Call(hwnd)
	var cr windowRect
	if r, _, _ := procGetClientRect.Call(hwnd, uintptr(unsafe.Pointer(&cr))); r == 0 {
		return htClient
	}
	origin := point{}
	procClientToScreen.Call(hwnd, uintptr(unsafe.Pointer(&origin)))
	cx := x - origin.X
	cy := y - origin.Y
	titlebar := scaledStandaloneDimension(standaloneTitlebarHeight, dpi)
	buttonsWidth := scaledStandaloneDimension(standaloneTitlebarButtonWidth*standaloneTitlebarButtonCount, dpi)
	inButtons := cx >= cr.Right-buttonsWidth && cx < cr.Right && cy >= 0 && cy < titlebar
	if zoomed == 0 {
		var wr windowRect
		if r, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&wr))); r != 0 {
			border := scaledStandaloneDimension(standaloneResizeBorder, dpi)
			onLeft := x >= wr.Left && x < wr.Left+border
			onRight := x < wr.Right && x >= wr.Right-border
			onTop := y >= wr.Top && y < wr.Top+border && !inButtons
			onBottom := y < wr.Bottom && y >= wr.Bottom-border
			switch {
			case onTop && onLeft:
				return htTopLeft
			case onTop && onRight:
				return htTopRight
			case onBottom && onLeft:
				return htBottomLeft
			case onBottom && onRight:
				return htBottomRight
			case onLeft:
				return htLeft
			case onRight:
				return htRight
			case onTop:
				return htTop
			case onBottom:
				return htBottom
			}
		}
	}
	if cy >= 0 && cy < titlebar {
		if inButtons {
			return htClient
		}
		return htCaption
	}
	return htClient
}

// standaloneResizeHitCode 把页面边缘拖拽方向映射成系统非客户区命中码，交给系统原生缩放循环。
func standaloneResizeHitCode(action string) uintptr {
	switch action {
	case "resize-left":
		return htLeft
	case "resize-right":
		return htRight
	case "resize-top":
		return htTop
	case "resize-bottom":
		return htBottom
	case "resize-top-left":
		return htTopLeft
	case "resize-top-right":
		return htTopRight
	case "resize-bottom-left":
		return htBottomLeft
	case "resize-bottom-right":
		return htBottomRight
	}
	return 0
}

// startNativeWindowLoop 在 UI 线程释放鼠标捕获并发送 WM_NCLBUTTONDOWN，
// 让系统接管标题栏拖动或边缘缩放的模态循环（WebView 覆盖客户区时命中测试走不到宿主窗口）。
func startNativeWindowLoop(hwnd uintptr, hitCode uintptr) {
	if standaloneWindowDispatch == nil {
		return
	}
	standaloneWindowDispatch(func() {
		procReleaseCapture.Call()
		procSendMessageW.Call(hwnd, wmNclButtonDown, hitCode, 0)
	})
}

// standaloneWindowAction 处理页面自绘标题栏发来的操作：置顶切换、最小化、最大化/还原、关闭、拖动与边缘缩放。
func standaloneWindowAction(action string) map[string]interface{} {
	hwnd := standaloneWindowHandle
	if hwnd == 0 {
		return map[string]interface{}{"ok": false}
	}
	zoomed := false
	if z, _, _ := procIsZoomed.Call(hwnd); z != 0 {
		zoomed = true
	}
	switch action {
	case "pin-toggle":
		standaloneWindowPinned = !standaloneWindowPinned
		target := hwndNoTopmost
		if standaloneWindowPinned {
			target = hwndTopmost
		}
		procSetWindowPos.Call(hwnd, target, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoActivate)
	case "minimize":
		procShowWindow.Call(hwnd, swMinimize)
	case "maximize-toggle":
		if zoomed {
			procShowWindow.Call(hwnd, swRestore)
		} else {
			// 最大化前立即落盘普通尺寸，避免防抖保存尚未执行就丢掉最后一次缩放
			saveStandaloneWindowSize(standaloneWindowProfile)
			procShowWindow.Call(hwnd, swMaximize)
		}
		if z, _, _ := procIsZoomed.Call(hwnd); z != 0 {
			zoomed = true
		} else {
			zoomed = false
		}
	case "close":
		procPostMessageW.Call(hwnd, wmClose, 0, 0)
	case "drag":
		startNativeWindowLoop(hwnd, htCaption)
	default:
		if code := standaloneResizeHitCode(action); code != 0 && !zoomed {
			startNativeWindowLoop(hwnd, code)
		}
	}
	return map[string]interface{}{"ok": true, "pinned": standaloneWindowPinned, "maximized": zoomed}
}

// windowMinTrackSize 返回窗口可缩到的最小尺寸：允许缩到紧凑尺寸，面板内容随窗口大小自适应；
// 屏幕本身比最小尺寸小时按工作区收窄。
func windowMinTrackSize(hwnd uintptr) (int32, int32) {
	dpi := currentSystemDPI()
	if err := procGetDpiForWindow.Find(); err == nil && hwnd != 0 {
		if value, _, _ := procGetDpiForWindow.Call(hwnd); value >= 96 {
			dpi = int32(value)
		}
	}
	width := scaledStandaloneDimension(standaloneMinWidth, dpi)
	height := scaledStandaloneDimension(standaloneMinHeight, dpi)
	work := primaryWorkArea()
	workW := work.Right - work.Left
	workH := work.Bottom - work.Top
	if workW > 0 && width > workW {
		width = workW
	}
	if workH > 0 && height > workH {
		height = workH
	}
	return width, height
}

func standaloneWndProc(hwnd, msg, wParam, lParam uintptr) uintptr {
	switch msg {
	case wmNcCalcSize:
		// 去掉系统标题栏 让页面自绘标题栏覆盖整个窗口；最大化时客户区对齐当前显示器工作区
		if wParam != 0 && lParam != 0 {
			if zoomed, _, _ := procIsZoomed.Call(hwnd); zoomed != 0 {
				params := (*ncCalcSizeParams)(unsafe.Pointer(lParam))
				params.Rc = monitorWorkArea(hwnd)
			}
		}
		return 0
	case wmNcHitTest:
		if lParam != 0 {
			return standaloneHitTest(hwnd, lParam)
		}
	case wmClose:
		// 关闭前落盘窗口状态：最大化只记状态并保留上次普通尺寸，普通窗口保存尺寸并清除最大化标记
		if zoomed, _, _ := procIsZoomed.Call(hwnd); zoomed != 0 {
			saveStandaloneWindowMaximized(standaloneWindowProfile, true)
		} else {
			saveStandaloneWindowSize(standaloneWindowProfile)
		}
		// 常驻托盘：点关闭只隐藏窗口、进程继续驻留，从托盘或快捷方式均可唤出；
		// 只有托盘右键「退出」才真正结束进程。
		if !trayExiting {
			procShowWindow.Call(hwnd, swHide)
			return 0
		}
	}
	var result uintptr
	if standaloneOriginalProc == 0 {
		result, _, _ = procDefWindowProcW.Call(hwnd, msg, wParam, lParam)
	} else {
		result, _, _ = procCallWindowProcW.Call(standaloneOriginalProc, hwnd, msg, wParam, lParam)
	}
	// 先让默认窗口过程填好 MaxSize 等默认值，再覆盖最小尺寸，避免被默认值冲掉
	switch msg {
	case wmGetMinMaxInfo:
		if lParam != 0 {
			info := (*minMaxInfo)(unsafe.Pointer(lParam))
			minW, minH := windowMinTrackSize(hwnd)
			if minW > 0 && minH > 0 {
				info.MinTrackSize.X = minW
				info.MinTrackSize.Y = minH
			}
		}
	case wmDpiChanged:
		// 跨显示器移动且 DPI 变化时按系统建议的矩形重排，最大化状态保持不动
		if lParam != 0 {
			if zoomed, _, _ := procIsZoomed.Call(hwnd); zoomed == 0 {
				rect := (*windowRect)(unsafe.Pointer(lParam))
				procSetWindowPos.Call(hwnd, 0,
					uintptr(int64(rect.Left)), uintptr(int64(rect.Top)),
					uintptr(int64(rect.Right-rect.Left)), uintptr(int64(rect.Bottom-rect.Top)),
					swpNoZOrder|swpNoActivate)
			}
		}
	case wmSize:
		// 最大化状态变化时通知页面切换最大化/还原图标并落盘状态（SIZE_MINIMIZED=1 不处理，还原时 wParam 为 0）
		if wParam != wmSizeMinimized && standaloneWindowEval != nil {
			maximized := false
			if zoomed, _, _ := procIsZoomed.Call(hwnd); zoomed != 0 {
				maximized = true
			}
			if maximized != standaloneMaximizedSent {
				standaloneMaximizedSent = maximized
				if standaloneWindowReady {
					saveStandaloneWindowMaximized(standaloneWindowProfile, maximized)
					if maximized {
						standaloneWindowEval("window.__wddSetWindowMaximized && window.__wddSetWindowMaximized(true)")
					} else {
						standaloneWindowEval("window.__wddSetWindowMaximized && window.__wddSetWindowMaximized(false)")
					}
				}
			}
		}
		// 普通状态下窗口尺寸变化后防抖保存 最大化/最小化不覆盖上次的普通尺寸
		if wParam == wmSizeRestored {
			scheduleStandaloneWindowSizeSave()
		}
	case wmExitSizeMove:
		// 拖动缩放结束后立即保存最终尺寸
		saveStandaloneWindowSize(standaloneWindowProfile)
	}
	return result
}

// installStandaloneWindowHook 接管窗口过程以响应最小尺寸与 DPI 变化，其余消息交回 WebView2 原窗口过程。
func installStandaloneWindowHook(hwnd uintptr) {
	if err := procSetWindowLongPtrW.Find(); err != nil {
		return
	}
	original, _, _ := procSetWindowLongPtrW.Call(hwnd, gwlpWndProc, standaloneHookProc)
	standaloneOriginalProc = original
}

// isStandaloneAppProfile 判断该产品是否使用独立应用窗口。
// 四个产品（WorkDaddy 系与 CodeDaddy 系）统一为独立应用窗口，不再向宿主客户端注入面板。
func isStandaloneAppProfile(profile string) bool {
	_ = profile
	return true
}

// standaloneAppUserModelID 让任务栏按产品分开显示：启动器文件名与当前产品一致时
// 直接使用启动器完整路径，和任务栏固定快捷方式（系统按目标路径生成的 AppID）合并；
// 同一份 exe 用 --profile 切到别的产品时退回按 profile 区分的显式身份，避免两个产品并成一组。
func standaloneAppUserModelID(profile string) string {
	if exe, err := os.Executable(); err == nil {
		if profileFromLauncherBaseName(filepath.Base(exe)) == profile {
			if resolved, absErr := filepath.Abs(exe); absErr == nil {
				return resolved
			}
			return exe
		}
	}
	return "WorkDaddy.Launcher." + profile
}

// setAppUserModelID 让任务栏按启动器自己的身份分组并显示启动器图标，而不是浏览器图标。
func setAppUserModelID(profile string) {
	id := standaloneAppUserModelID(profile)
	procSetCurrentProcessExplicitAppUserModelID.Call(uintptr(unsafe.Pointer(utf16Ptr(id))))
}

// standaloneUIURL 读取守护进程写入的 ui-port.json，拼出独立面板地址。
func standaloneUIURL(profile string) string {
	dir, err := dataDir(profile)
	if err != nil {
		return ""
	}
	port := persistedUiPort(profile, dir)
	if port <= 0 {
		return ""
	}
	return "http://127.0.0.1:" + strconv.Itoa(port) + "/panel"
}

// readPanelTicket 读取守护进程写在数据目录里的面板票据；缺失时返回空串。
// 面板页面内嵌 API token，守护进程只接受带票据的导航。
func readPanelTicket(dir string) string {
	data, err := os.ReadFile(filepath.Join(dir, ".panel-ticket"))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

// panelNavigationURL 在面板地址后附加票据；票据为空时保持原地址，兼容旧版守护进程。
func panelNavigationURL(dir, panelURL string) string {
	ticket := readPanelTicket(dir)
	if ticket == "" {
		return panelURL
	}
	return panelURL + "?ticket=" + ticket
}

// applyOwnWindowChrome 把窗口图标换成启动器自己的图标，按当前分辨率把上次普通尺寸居中摆放；
// 上次处于最大化时先摆好还原尺寸再最大化，还原时回到该尺寸。
func applyOwnWindowChrome(hwnd uintptr, profile string, width, height int32, work windowRect, maximized bool) {
	if exe, err := os.Executable(); err == nil {
		var big, small uintptr
		procExtractIconExW.Call(
			uintptr(unsafe.Pointer(utf16Ptr(exe))), 0,
			uintptr(unsafe.Pointer(&big)), uintptr(unsafe.Pointer(&small)), 1,
		)
		if big != 0 {
			procSendMessageW.Call(hwnd, wmSetIcon, iconBig, big)
		}
		if small != 0 {
			procSendMessageW.Call(hwnd, wmSetIcon, iconSmall, small)
		}
	}
	workW := work.Right - work.Left
	workH := work.Bottom - work.Top
	x := work.Left + (workW-width)/2
	y := work.Top + (workH-height)/2
	if maximized {
		procSetWindowPos.Call(hwnd, hwndNoTopmost,
			uintptr(int64(x)), uintptr(int64(y)),
			uintptr(int64(width)), uintptr(int64(height)),
			swpShowWindow)
		procShowWindow.Call(hwnd, swMaximize)
	} else {
		procShowWindow.Call(hwnd, swShowNormal)
		procSetWindowPos.Call(hwnd, hwndNoTopmost,
			uintptr(int64(x)), uintptr(int64(y)),
			uintptr(int64(width)), uintptr(int64(height)),
			swpShowWindow)
	}
	procSetForegroundWindow.Call(hwnd)
}

// findStandaloneWindow 按窗口类名与标题前缀找到已打开的独立应用窗口，标题带版本号也能匹配。
func findStandaloneWindow(profile string) uintptr {
	prefix := productName(profile)
	classPtr := utf16Ptr("webview")
	var after uintptr
	for {
		hwnd, _, _ := procFindWindowExW.Call(0, after, uintptr(unsafe.Pointer(classPtr)), 0)
		if hwnd == 0 {
			return 0
		}
		after = hwnd
		buf := make([]uint16, 256)
		n, _, _ := procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
		if n > 0 {
			title := syscall.UTF16ToString(buf[:n])
			if title == prefix || strings.HasPrefix(title, prefix+" v") {
				return hwnd
			}
		}
	}
}

// activateExistingStandaloneWindow 重复点击启动器时把已有窗口拉到前台，已最大化或调整过的窗口保持原状。
func activateExistingStandaloneWindow(profile string) {
	hwnd := findStandaloneWindow(profile)
	if hwnd == 0 {
		return
	}
	// 托盘隐藏态先恢复显示，保持上次的最大化状态
	if visible, _, _ := procIsWindowVisible.Call(hwnd); visible == 0 {
		procShowWindow.Call(hwnd, swShowNormal)
		if prefs, ok := loadStandaloneWindowPrefs(profile); ok && prefs.Maximized {
			procShowWindow.Call(hwnd, swMaximize)
		}
	} else if iconic, _, _ := procIsIconic.Call(hwnd); iconic != 0 {
		// 只有最小化时才恢复；正常或最大化窗口直接拉到前台，避免把用户最大化或调大的窗口还原成默认大小
		procShowWindow.Call(hwnd, swRestore)
	}
	procSetForegroundWindow.Call(hwnd)
}

// openFallbackBrowserWindow 缺少 WebView2 Runtime 时退回系统浏览器应用窗口，保证还能用。
func openFallbackBrowserWindow(profile string) bool {
	url := standaloneUIURL(profile)
	dir, err := dataDir(profile)
	if url == "" || err != nil {
		return false
	}
	profileDir := filepath.Join(dir, "wdd-panel-window")
	_ = os.MkdirAll(profileDir, 0700)
	candidates := make([]string, 0, 6)
	for _, root := range []string{os.Getenv("ProgramFiles(x86)"), os.Getenv("ProgramFiles"), os.Getenv("LOCALAPPDATA")} {
		if root == "" {
			continue
		}
		candidates = append(candidates,
			filepath.Join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
			filepath.Join(root, "Google", "Chrome", "Application", "chrome.exe"),
		)
	}
	for _, exe := range candidates {
		if !pathExists(exe) {
			continue
		}
		appURL := panelNavigationURL(dir, url)
		if strings.Contains(appURL, "?") {
			appURL += "&window=1"
		} else {
			appURL += "?window=1"
		}
		cmd := exec.Command(exe,
			"--app="+appURL,
			"--user-data-dir="+profileDir,
			"--window-size="+strconv.Itoa(standaloneWindowWidth)+","+strconv.Itoa(standaloneWindowHeight),
			"--no-first-run",
		)
		if err := cmd.Start(); err == nil {
			return true
		}
	}
	return false
}

// windowTheme 只保留窗口标题栏需要的字段：深浅色与主题色表。
// Dark 为 nil 表示跟随系统 此时由 Windows 个性化设置决定深浅。
type windowTheme struct {
	Dark   *bool
	Colors map[string]string
}

// 宿主官方深色 浅色背景与文字色 主题没带色板（如跟随系统）时标题栏用这套颜色兜底。
const (
	hostDarkCaptionColor  = "#1f1f1f"
	hostDarkTextColor     = "#ffffff"
	hostLightCaptionColor = "#ffffff"
	hostLightTextColor    = "#000000"
)

// systemUsesDarkApps 读取 Windows 个性化里的应用深浅色设置 与独立页面 matchMedia 判断一致。
func systemUsesDarkApps() bool {
	subkey, err := syscall.UTF16PtrFromString(`Software\Microsoft\Windows\CurrentVersion\Themes\Personalize`)
	if err != nil {
		return false
	}
	valueName, err := syscall.UTF16PtrFromString("AppsUseLightTheme")
	if err != nil {
		return false
	}
	var key uintptr
	const hkeyCurrentUser = 0x80000001
	const keyRead = 0x20019
	if r, _, _ := procRegOpenKeyExW.Call(hkeyCurrentUser, uintptr(unsafe.Pointer(subkey)), 0, keyRead, uintptr(unsafe.Pointer(&key))); r != 0 {
		return false
	}
	defer procRegCloseKey.Call(key)
	var value uint32
	var size uint32 = 4
	if r, _, _ := procRegQueryValueExW.Call(key, uintptr(unsafe.Pointer(valueName)), 0, 0, uintptr(unsafe.Pointer(&value)), uintptr(unsafe.Pointer(&size))); r != 0 {
		return false
	}
	return value == 0
}

func themeIsDark(theme windowTheme) bool {
	if theme.Dark != nil {
		return *theme.Dark
	}
	return systemUsesDarkApps()
}

// fetchWindowTheme 从守护进程读取当前主题，独立页面与窗口标题栏共用同一份主题配置。
func fetchWindowTheme(panelURL string, timeout time.Duration) (windowTheme, bool) {
	if panelURL == "" {
		return windowTheme{}, false
	}
	themeURL := strings.TrimSuffix(panelURL, "/panel") + "/panel/theme"
	client := &http.Client{Timeout: timeout}
	resp, err := client.Get(themeURL)
	if err != nil {
		return windowTheme{}, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return windowTheme{}, false
	}
	var payload struct {
		OK     bool              `json:"ok"`
		Dark   *bool             `json:"dark"`
		Colors map[string]string `json:"colors"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&payload); err != nil || !payload.OK {
		return windowTheme{}, false
	}
	return windowTheme{Dark: payload.Dark, Colors: payload.Colors}, true
}

// fetchWindowVersion 从守护进程读取版本号，用于在原生标题栏显示 WorkDaddy vX.Y.Z。
func fetchWindowVersion(panelURL string, timeout time.Duration) string {
	if panelURL == "" {
		return ""
	}
	versionURL := strings.TrimSuffix(panelURL, "/panel") + "/panel/version"
	client := &http.Client{Timeout: timeout}
	resp, err := client.Get(versionURL)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return ""
	}
	var payload struct {
		OK      bool   `json:"ok"`
		Version string `json:"version"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&payload); err != nil || !payload.OK {
		return ""
	}
	return strings.TrimSpace(payload.Version)
}

// parseThemeColor 把主题里的 #rrggbb 转成 Win32 COLORREF（0x00BBGGRR），非纯色值返回 false。
func parseThemeColor(value string) (uint32, bool) {
	value = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(value), "#"))
	if len(value) == 8 {
		value = value[:6]
	}
	if len(value) != 6 {
		return 0, false
	}
	raw, err := strconv.ParseUint(value, 16, 32)
	if err != nil {
		return 0, false
	}
	r := uint32((raw >> 16) & 0xff)
	g := uint32((raw >> 8) & 0xff)
	b := uint32(raw & 0xff)
	return r | (g << 8) | (b << 16), true
}

// applyTitleBarTheme 让窗口顶部标题栏跟随面板主题：深色主题用深色标题栏并染成当前主题色。
func applyTitleBarTheme(hwnd uintptr, theme windowTheme) {
	if hwnd == 0 {
		return
	}
	if err := procDwmSetWindowAttribute.Find(); err != nil {
		return
	}
	dark := themeIsDark(theme)
	darkFlag := uint32(0)
	if dark {
		darkFlag = 1
	}
	hr, _, _ := procDwmSetWindowAttribute.Call(
		hwnd, dwmwaUseImmersiveDarkMode,
		uintptr(unsafe.Pointer(&darkFlag)), uintptr(unsafe.Sizeof(darkFlag)),
	)
	if hr != 0 {
		procDwmSetWindowAttribute.Call(
			hwnd, dwmwaUseImmersiveDarkModeLegacy,
			uintptr(unsafe.Pointer(&darkFlag)), uintptr(unsafe.Sizeof(darkFlag)),
		)
	}
	// Windows 11 支持直接指定标题栏与标题文字颜色；主题没带色板时用宿主官方配色兜底
	captionHex := theme.Colors["--wb-bg-primary"]
	textHex := theme.Colors["--wb-color-text-primary"]
	if captionHex == "" || textHex == "" {
		if dark {
			if captionHex == "" {
				captionHex = hostDarkCaptionColor
			}
			if textHex == "" {
				textHex = hostDarkTextColor
			}
		} else {
			if captionHex == "" {
				captionHex = hostLightCaptionColor
			}
			if textHex == "" {
				textHex = hostLightTextColor
			}
		}
	}
	caption := uint32(dwmwaColorDefault)
	if value, ok := parseThemeColor(captionHex); ok {
		caption = value
	}
	procDwmSetWindowAttribute.Call(hwnd, dwmwaCaptionColor, uintptr(unsafe.Pointer(&caption)), uintptr(unsafe.Sizeof(caption)))
	textColor := uint32(dwmwaColorDefault)
	if value, ok := parseThemeColor(textHex); ok {
		textColor = value
	}
	procDwmSetWindowAttribute.Call(hwnd, dwmwaTextColor, uintptr(unsafe.Pointer(&textColor)), uintptr(unsafe.Sizeof(textColor)))
	// 通知窗口框架重绘标题栏，切换主题后立即生效
	procSetWindowPos.Call(hwnd, 0, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoZOrder|swpNoActivate|swpFrameChanged)
}

func windowThemeSignature(theme windowTheme) string {
	return strconv.FormatBool(themeIsDark(theme)) + "|" + theme.Colors["--wb-bg-primary"] + "|" + theme.Colors["--wb-color-text-primary"]
}

// watchWindowTheme 轮询当前主题，用户在面板里切换主题后顶部标题栏跟着变色。
func watchWindowTheme(hwnd uintptr, panelURL string, initial windowTheme, done <-chan struct{}) {
	last := windowThemeSignature(initial)
	ticker := time.NewTicker(1200 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case <-ticker.C:
			theme, ok := fetchWindowTheme(panelURL, 900*time.Millisecond)
			if !ok {
				continue
			}
			signature := windowThemeSignature(theme)
			if signature == last {
				continue
			}
			last = signature
			applyTitleBarTheme(hwnd, theme)
		}
	}
}

// runStandaloneAppWindow 用内嵌 WebView2 的原生窗口承载独立面板。
// 窗口属于 WorkDaddyLauncher.exe 自己，标题栏与任务栏显示的都是启动器图标。
func runStandaloneAppWindow(appDir, profile string) int {
	setAppUserModelID(profile)
	enablePerMonitorDPI()
	url := standaloneUIURL(profile)
	if url == "" {
		messageBox(productName(profile), "无法确定本地服务端口，请查看 native-launcher.log 后重试。", mbOK|mbIconError)
		return exitFailure
	}
	dir, err := dataDir(profile)
	if err != nil {
		messageBox(productName(profile), "无法确定数据目录："+err.Error(), mbOK|mbIconError)
		return exitFailure
	}
	webData := filepath.Join(dir, "webview2")
	_ = os.MkdirAll(webData, 0700)
	initialPrefs, _ := loadStandaloneWindowPrefs(profile)
	initialWidth, initialHeight, workArea := standaloneWindowBounds(profile)
	initialTheme, _ := fetchWindowTheme(url, 900*time.Millisecond)
	windowTitle := productName(profile)
	if version := fetchWindowVersion(url, 900*time.Millisecond); version != "" {
		windowTitle += " v" + version
	}
	w := webview2.NewWithOptions(webview2.WebViewOptions{
		Debug:     false,
		DataPath:  webData,
		AutoFocus: true,
		WindowOptions: webview2.WindowOptions{
			Title:  windowTitle,
			Width:  uint(initialWidth),
			Height: uint(initialHeight),
			Center: true,
		},
	})
	if w == nil {
		if openFallbackBrowserWindow(profile) {
			return 0
		}
		messageBox(productName(profile), "无法创建应用窗口。\n\n请确认系统已安装 Microsoft Edge WebView2 Runtime 后重试。", mbOK|mbIconError)
		return exitFailure
	}
	defer w.Destroy()
	if hwnd := uintptr(w.Window()); hwnd != 0 {
		standaloneWindowHandle = hwnd
		standaloneWindowEval = w.Eval
		standaloneWindowDispatch = w.Dispatch
		standaloneWindowProfile = profile
		standaloneWindowPinned = false
		standaloneMaximizedSent = false
		standaloneWindowReady = false
		_ = w.Bind("wddWindowAction", standaloneWindowAction)
		installStandaloneWindowHook(hwnd)
		applyTitleBarTheme(hwnd, initialTheme)
		applyOwnWindowChrome(hwnd, profile, initialWidth, initialHeight, workArea, initialPrefs.Maximized)
		standaloneMaximizedSent = initialPrefs.Maximized
		standaloneWindowReady = true
		done := make(chan struct{})
		defer close(done)
		go watchWindowTheme(hwnd, url, initialTheme, done)
		// 注册常驻托盘图标：关闭窗口后进程驻留，可从托盘唤出面板或退出
		defer removeTrayIcon()
		if icon := trayIconFromExecutable(); icon != 0 {
			registerTrayIcon(icon, productName(profile))
		}
	}
	w.Navigate(panelNavigationURL(dir, url))
	w.Run()
	return 0
}
