//go:build windows

package main

import (
	"os"
	"sync"
	"syscall"
	"unsafe"
)

const (
	wmNull              = 0x0000
	wmUser              = 0x0400
	trayCallbackMessage = wmUser + 1
	trayMenuOpen        = 1001
	trayMenuExit        = 1002
	wmTrayTaskbar       = 0x001D // TaskbarCreated: explorer 重启后需重新注册托盘图标

	nimAdd    = 0x00000000
	nimModify = 0x00000001
	nimDelete = 0x00000002

	nifMessage = 0x00000001
	nifIcon    = 0x00000002
	nifTip     = 0x00000004

	wmLButtonUp     = 0x0202
	wmLButtonDblClk = 0x0203
	wmRButtonUp     = 0x0205
	wmCommand       = 0x0111

	tpLeftAlign   = 0x0000
	tpReturnCmd   = 0x0100
	mfString      = 0x0000
	mfByCommand   = 0x0000
	swHide        = 0
	wpCancel      = 0
)

var (
	procShellNotifyIconW        = shell32.NewProc("Shell_NotifyIconW")
	procDestroyIcon             = user32.NewProc("DestroyIcon")
	procCreatePopupMenu         = user32.NewProc("CreatePopupMenu")
	procAppendMenuW             = user32.NewProc("AppendMenuW")
	procTrackPopupMenu          = user32.NewProc("TrackPopupMenu")
	procDestroyMenu             = user32.NewProc("DestroyMenu")
	procGetCursorPos            = user32.NewProc("GetCursorPos")
	procSetForegroundWindowTray = user32.NewProc("SetForegroundWindow")
	procIsWindowVisible         = user32.NewProc("IsWindowVisible")
	procRegisterClassExW        = user32.NewProc("RegisterClassExW")
	procCreateWindowExW         = user32.NewProc("CreateWindowExW")
	procDestroyWindow           = user32.NewProc("DestroyWindow")
	procDefWindowProcTray       = user32.NewProc("DefWindowProcW")
	procPostQuitMessage         = user32.NewProc("PostQuitMessage")
	trayCallbackOnce            sync.Once
	trayCallbackValue           uintptr
)

type notifyIconData struct {
	Size                uint32
	HWnd                uintptr
	UID                 uint32
	Flags               uint32
	CallbackMessage     uint32
	Icon                uintptr
	Tip                 [128]uint16
	State               uint32
	StateMask           uint32
	Info                [256]uint16
	Timeout             uint32
	Version             uint32
	InfoTitle           [64]uint16
	InfoFlags           uint32
	GuidItem            [16]byte
	BalloonIcon         uintptr
}

type wndClassEx struct {
	Size          uint32
	Style         uint32
	WndProc       uintptr
	ClsExtra      int32
	WndExtra      int32
	Instance      uintptr
	Icon          uintptr
	Cursor        uintptr
	Background    uintptr
	MenuName      *uint16
	ClassName     *uint16
	IconSm        uintptr
}

var (
	trayHwnd        uintptr
	trayIcon        uintptr
	trayExiting     bool
	trayWindowTitle string
)

func trayWndProcCallback() uintptr {
	trayCallbackOnce.Do(func() { trayCallbackValue = syscall.NewCallback(trayWndProc) })
	return trayCallbackValue
}

func trayClassAtom() uint16 {
	class := utf16Ptr("WorkDaddyTrayMessageWindow")
	cls := wndClassEx{
		Size:      uint32(unsafe.Sizeof(wndClassEx{})),
		WndProc:   trayWndProcCallback(),
		ClassName: class,
	}
	atom, _, _ := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&cls)))
	return uint16(atom)
}

func trayWndProc(hwnd, msg, wParam, lParam uintptr) uintptr {
	switch msg {
	case trayCallbackMessage:
		switch lParam {
		case wmLButtonUp, wmLButtonDblClk:
			showStandaloneWindowFromTray()
		case wmRButtonUp:
			showTrayMenu()
		}
		return 0
	case wmCommand:
		switch int(wParam & 0xFFFF) {
		case trayMenuOpen:
			showStandaloneWindowFromTray()
		case trayMenuExit:
			exitStandaloneFromTray()
		}
		return 0
	case wmTrayTaskbar:
		if trayIcon != 0 {
			registerTrayIcon(trayIcon, trayWindowTitle)
		}
		return 0
	}
	result, _, _ := procDefWindowProcTray.Call(hwnd, msg, wParam, lParam)
	return result
}

func showTrayMenu() {
	menu, _, _ := procCreatePopupMenu.Call()
	if menu == 0 {
		return
	}
	defer procDestroyMenu.Call(menu)
	procAppendMenuW.Call(menu, mfString|mfByCommand, trayMenuOpen, uintptr(unsafe.Pointer(utf16Ptr("打开面板"))))
	procAppendMenuW.Call(menu, mfString|mfByCommand, trayMenuExit, uintptr(unsafe.Pointer(utf16Ptr("退出"))))
	var pos point
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&pos)))
	// Windows 托盘菜单标准做法：先把隐藏消息窗口置前，确保菜单能接收点击并自动 dismiss。
	procSetForegroundWindowTray.Call(trayHwnd)
	procPostMessageW.Call(trayHwnd, wmNull, 0, 0)
	selection, _, _ := procTrackPopupMenu.Call(
		menu, tpLeftAlign|tpReturnCmd, uintptr(pos.X), uintptr(pos.Y), 0, trayHwnd, 0,
	)
	switch int(selection) {
	case trayMenuOpen:
		showStandaloneWindowFromTray()
	case trayMenuExit:
		exitStandaloneFromTray()
	}
}

func showStandaloneWindowFromTray() {
	hwnd := standaloneWindowHandle
	if hwnd == 0 {
		return
	}
	visible, _, _ := procIsWindowVisible.Call(hwnd)
	if visible == 0 {
		procShowWindow.Call(hwnd, swShowNormal)
		if initialPrefs, ok := loadStandaloneWindowPrefs(standaloneWindowProfile); ok && initialPrefs.Maximized {
			procShowWindow.Call(hwnd, swMaximize)
		}
	} else {
		if iconic, _, _ := procIsIconic.Call(hwnd); iconic != 0 {
			procShowWindow.Call(hwnd, swRestore)
		}
	}
	procSetForegroundWindow.Call(hwnd)
}

func exitStandaloneFromTray() {
	trayExiting = true
	removeTrayIcon()
	if hwnd := standaloneWindowHandle; hwnd != 0 {
		procPostMessageW.Call(hwnd, wmClose, 0, 0)
	} else {
		procPostQuitMessage.Call(0)
	}
}

func registerTrayIcon(icon uintptr, tip string) {
	trayIcon = icon
	trayWindowTitle = tip
	if trayHwnd == 0 {
		atom := trayClassAtom()
		if atom == 0 {
			return
		}
		className := utf16Ptr("WorkDaddyTrayMessageWindow")
		// MAKEINTATOM：atom 值作为 lpClassName 传入（高位 0）
		trayHwnd, _, _ = procCreateWindowExW.Call(
			0,                                      // dwExStyle
			uintptr(atom),                          // lpClassName (MAKEINTATOM)
			uintptr(unsafe.Pointer(className)),      // lpWindowName
			0,                                      // dwStyle
			0, 0, 0, 0,                             // x, y, nWidth, nHeight
			0,                                      // hWndParent
			0,                                      // hMenu
			0,                                      // hInstance
			0,                                      // lpParam
		)
		if trayHwnd == 0 {
			trayHwnd, _, _ = procCreateWindowExW.Call(
				0, uintptr(unsafe.Pointer(className)), uintptr(unsafe.Pointer(className)),
				0, 0, 0, 0, 0, 0, 0, 0, 0,
			)
		}
	}
	if trayHwnd == 0 {
		return
	}
	data := notifyIconData{
		Size:            uint32(unsafe.Sizeof(notifyIconData{})),
		HWnd:            trayHwnd,
		UID:             1,
		Flags:           nifMessage | nifIcon | nifTip,
		CallbackMessage: trayCallbackMessage,
		Icon:            icon,
	}
	copy(data.Tip[:], utf16Slice(trayWindowTitle, len(data.Tip)-1))
	procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&data)))
}

func removeTrayIcon() {
	if trayHwnd == 0 {
		return
	}
	data := notifyIconData{
		Size: uint32(unsafe.Sizeof(notifyIconData{})),
		HWnd: trayHwnd,
		UID:  1,
	}
	procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&data)))
	procDestroyWindow.Call(trayHwnd)
	trayHwnd = 0
	trayIcon = 0
}

func utf16Slice(value string, max int) []uint16 {
	runes := []rune(value)
	if len(runes) > max {
		runes = runes[:max]
	}
	out := make([]uint16, 0, len(runes))
	for _, r := range runes {
		out = append(out, uint16(r))
	}
	return out
}

func trayIconFromExecutable() uintptr {
	exe, err := os.Executable()
	if err != nil {
		return 0
	}
	var big, small uintptr
	procExtractIconExW.Call(
		uintptr(unsafe.Pointer(utf16Ptr(exe))), 0,
		uintptr(unsafe.Pointer(&big)), uintptr(unsafe.Pointer(&small)), 1,
	)
	if big != 0 {
		procDestroyIcon.Call(big)
	}
	return small
}
