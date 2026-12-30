Option Explicit

' WorkDaddy Windows auto-update broker script.
'
' Why this file exists:
'   Child processes spawned by Node on Windows are placed in a Job Object; when the
'   parent (daemon) exits the job closes and children are killed with KILL_ON_JOB_CLOSE.
'   detached:true decouples them, but PowerShell 5.1 / cmd.exe are console programs and
'   silently exit during host initialization in a detached (no console) environment, so
'   the -File script never runs. wscript.exe is a GUI-subsystem process (no console
'   dependency); its WScript.Shell.Run uses ShellExecute to create a fully independent
'   process tree, so the update script keeps running regardless of the parent.
'
' IMPORTANT: keep this file pure ASCII and CRLF terminated.
'   WSH parses .vbs files using the system ANSI code page (CP936 on Chinese Windows).
'   UTF-8 non-ASCII comments can pair a trailing byte with the following CR/LF and
'   swallow line breaks, merging code into comments and causing a VBScript compile
'   error ("Expected statement") before the update can start. Non-ASCII text must be
'   built with ChrW() instead of raw UTF-8 bytes.
'
' ShellExecute caveat: the first token of sh.Run's command line must be a resolvable
'   executable: a quoted full path or a bare name (powershell.exe) is reliable.
'   Therefore this script hard-codes the bare name powershell.exe (System32 is always
'   on PATH) and quotes every following argument.
'
' Usage (called by daemon.js applyUpdate()):
'   wscript.exe //nologo apply-update.vbs <apply-update.ps1> -SrcPackage <package> -AppDir <dir> -Port <port> -LogPath <log> -AttemptId <id> [-DeadlineAt <iso>]

Dim shell, i, cmd, argText, hasBadArgument

' Keep the whole global script protected: an unhandled WSH runtime error shows a
' Windows Script Host dialog on the desktop and leaves no trace in apply.log.
On Error Resume Next
Set shell = CreateObject("WScript.Shell")
If Err.Number <> 0 Then
  FailAndQuit Err.Number, "WScript.Shell initialization failed: " & Err.Description
End If
Err.Clear

Sub FailAndQuit(errNumber, description)
  On Error Resume Next
  WriteSpawnFailureReceipt errNumber, description
  Err.Clear
  WScript.Quit 1
End Sub

Function FindArgument(name)
  Dim index, found
  found = ""
  For index = 0 To WScript.Arguments.Count - 2
    If LCase(WScript.Arguments(index)) = LCase(name) Then
      found = WScript.Arguments(index + 1)
      Exit For
    End If
  Next
  FindArgument = found
End Function

Function JsonEscape(value)
  Dim text
  text = CStr(value)
  text = Replace(text, "\", "\\")
  text = Replace(text, Chr(34), "\""")
  text = Replace(text, Chr(10), "\n")
  text = Replace(text, Chr(13), "\r")
  JsonEscape = text
End Function

' Argument escaping: package paths, install directories and log paths may contain
' spaces and theoretically double quotes. CommandLineToArgvW treats a doubled quote
' inside a quoted argument as one quote, so every argument is quoted with inner quotes
' doubled. CR/LF/TAB cannot be represented safely on a single command line and would
' be split into multiple arguments by powershell.exe (argument injection); reject them
' immediately and write a failure receipt.
Function HasControlChar(value)
  Dim text
  text = CStr(value)
  HasControlChar = (InStr(text, vbCr) > 0 Or InStr(text, vbLf) > 0 Or InStr(text, vbTab) > 0)
End Function

Function QuoteArgument(value)
  Dim text
  text = CStr(value)
  QuoteArgument = """" & Replace(text, """", """""") & """"
End Function

Function IsoLocal(value)
  IsoLocal = Year(value) & "-" & Right("0" & Month(value), 2) & "-" & Right("0" & Day(value), 2) & _
    "T" & Right("0" & Hour(value), 2) & ":" & Right("0" & Minute(value), 2) & ":" & Right("0" & Second(value), 2)
End Function

' Write and append UTF-8 without BOM using binary streams: ADODB UTF-8 text
' streams emit a BOM, and mixing BOM/no-BOM appends makes readers misdecode the
' log. If ADODB is unavailable, fall back to a plain FSO write so the receipt
' is still emitted instead of raising a runtime dialog.
Sub AppendUtf8(path, text)
  Dim fso, exists, outStream, binStream, textStream, fallbackText
  On Error Resume Next
  Set fso = CreateObject("Scripting.FileSystemObject")
  exists = fso.FileExists(path)
  Set outStream = CreateObject("ADODB.Stream")
  outStream.Type = 1
  outStream.Open
  If exists Then
    Set binStream = CreateObject("ADODB.Stream")
    binStream.Type = 1
    binStream.Open
    binStream.LoadFromFile path
    If binStream.Size > 0 Then
      binStream.Position = 0
      binStream.CopyTo outStream
    End If
    binStream.Close
  End If
  Set textStream = CreateObject("ADODB.Stream")
  textStream.Type = 2
  textStream.Charset = "utf-8"
  textStream.Open
  textStream.WriteText text
  textStream.Position = 0
  textStream.Type = 1
  If textStream.Size >= 3 Then
    textStream.Position = 3
  Else
    textStream.Position = textStream.Size
  End If
  textStream.CopyTo outStream
  textStream.Close
  outStream.SaveToFile path, 2
  If Err.Number <> 0 Then
    Err.Clear
    Set fallbackText = fso.OpenTextFile(path, 8, True)
    fallbackText.Write text
    fallbackText.Close
  End If
  outStream.Close
  Err.Clear
End Sub

Sub WriteUtf8(path, text)
  Dim stream, binStream, fso, fallbackText
  On Error Resume Next
  Set stream = CreateObject("ADODB.Stream")
  stream.Type = 2
  stream.Charset = "utf-8"
  stream.Open
  stream.WriteText text
  stream.Position = 0
  stream.Type = 1
  If stream.Size >= 3 Then
    Set binStream = CreateObject("ADODB.Stream")
    binStream.Type = 1
    binStream.Open
    stream.Position = 3
    stream.CopyTo binStream
    binStream.SaveToFile path, 2
    binStream.Close
  Else
    stream.SaveToFile path, 2
  End If
  stream.Close
  If Err.Number <> 0 Then
    Err.Clear
    Set fso = CreateObject("Scripting.FileSystemObject")
    Set fallbackText = fso.CreateTextFile(path, True)
    fallbackText.Write text
    fallbackText.Close
  End If
  Err.Clear
End Sub

Sub WriteSpawnFailureReceipt(errNumber, description)
  Dim fso, logPath, receiptPath, attemptId, deadlineAt, startedAt, json, line
  On Error Resume Next
  Set fso = CreateObject("Scripting.FileSystemObject")
  If Err.Number <> 0 Then Exit Sub
  logPath = FindArgument("-LogPath")
  If logPath = "" Then logPath = fso.BuildPath(fso.GetSpecialFolder(2).Path, "workdaddy-apply-spawn-error.log")
  attemptId = FindArgument("-AttemptId")
  If attemptId = "" Then attemptId = "unknown"
  deadlineAt = FindArgument("-DeadlineAt")
  If deadlineAt = "" Then deadlineAt = IsoLocal(DateAdd("n", 30, Now))
  startedAt = IsoLocal(Now)
  json = "{""attemptId"":""" & JsonEscape(attemptId) & """,""status"":""error"",""stage"":""precheck""," & _
    """stageStartedAt"":""" & startedAt & """,""stageDeadlineAt"":""" & deadlineAt & """," & _
    """deadlineAt"":""" & deadlineAt & """,""pid"":0,""error"":""" & JsonEscape(description) & """," & _
    """errorCode"":""spawn-error"",""retryable"":true,""manualRequired"":false," & _
    """progressKnown"":false,""progress"":null,""rollbackSucceeded"":true,""finishedAt"":""" & startedAt & """}"
  line = "[apply] " & startedAt & " FAILED attempt=" & attemptId & " stage=precheck error=" & description & vbCrLf & _
    "[apply] " & startedAt & " ATTEMPT " & json & vbCrLf
  Err.Clear
  AppendUtf8 logPath, line
  If Err.Number = 0 Then
    receiptPath = fso.BuildPath(fso.GetParentFolderName(logPath), "apply-attempt.json")
    WriteUtf8 receiptPath, json & vbCrLf
  End If
  Err.Clear
End Sub

' ShellExecute can return 0 even when PowerShell was started successfully.
' Do not write a terminal failure receipt from rc=0 alone: that makes daemon
' report a failed update while the script is still replacing files. Wait for
' apply-attempt.json to contain an installing receipt with the same attemptId;
' only a timeout is a real spawn failure.
Function ReadAllText(path)
  Dim stream, text
  text = ""
  On Error Resume Next
  Set stream = CreateObject("ADODB.Stream")
  stream.Type = 2
  stream.Charset = "utf-8"
  stream.Open
  stream.LoadFromFile path
  text = stream.ReadText
  stream.Close
  ReadAllText = text
End Function

Function WaitForScriptStart(attemptId, timeoutMs)
  Dim fso, logPath, receiptPath, waited, text
  On Error Resume Next
  Set fso = CreateObject("Scripting.FileSystemObject")
  If Err.Number <> 0 Then
    WaitForScriptStart = False
    Exit Function
  End If
  logPath = FindArgument("-LogPath")
  If logPath = "" Then
    WaitForScriptStart = False
    Exit Function
  End If
  receiptPath = fso.BuildPath(fso.GetParentFolderName(logPath), "apply-attempt.json")
  waited = 0
  Do
    If fso.FileExists(receiptPath) Then
      text = ReadAllText(receiptPath)
      If InStr(text, """attemptId"":""" & attemptId & """") > 0 And _
         InStr(text, """status"":""installing""") > 0 Then
        WaitForScriptStart = True
        Exit Function
      End If
    End If
    WScript.Sleep 200
    waited = waited + 200
  Loop While waited < timeoutMs
  WaitForScriptStart = False
End Function

' Chinese message built with ChrW() to keep this source file ASCII-only:
' "Update launch arguments contain control characters such as CR/LF/TAB; refused."
Function ControlCharMessage()
  ControlCharMessage = ChrW(&H66F4) & ChrW(&H65B0) & ChrW(&H542F) & ChrW(&H52A8) & ChrW(&H53C2) & ChrW(&H6570) & ChrW(&H5305) & ChrW(&H542B) & ChrW(&H6362) & ChrW(&H884C) & ChrW(&H6216) & ChrW(&H5236) & ChrW(&H8868) & ChrW(&H7B26) & ChrW(&H7B49) & ChrW(&H63A7) & ChrW(&H5236) & ChrW(&H5B57) & ChrW(&H7B26) & ChrW(&HFF0C) & ChrW(&H5DF2) & ChrW(&H62D2) & ChrW(&H7EDD) & ChrW(&H6267) & ChrW(&H884C)
End Function

cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File "
hasBadArgument = False
For i = 0 To WScript.Arguments.Count - 1
  argText = WScript.Arguments(i)
  If HasControlChar(argText) Then
    hasBadArgument = True
    Exit For
  End If
  cmd = cmd & " " & QuoteArgument(argText)
Next
If WScript.Arguments.Count = 0 Then WScript.Quit 1
If hasBadArgument Then
  WriteSpawnFailureReceipt 0, ControlCharMessage()
  WScript.Quit 1
End If

' Change away from the install directory: daemon starts wscript with
' <AppDir>\scripts as cwd, and children inherit it, keeping the install directory
' "in use" and making portable Move-Item fail with directory busy.
Err.Clear
shell.CurrentDirectory = shell.ExpandEnvironmentStrings("%TEMP%")
Err.Clear

' 0 = hidden window; False = do not wait (this script exits immediately and
' powershell continues in an independent process tree).
Dim rc, errNum, errDesc
rc = shell.Run(cmd, 0, False)
errNum = Err.Number
errDesc = Err.Description
If errNum <> 0 Then
  FailAndQuit errNum, errDesc
End If
Err.Clear
' rc=0 is not always a failure: confirm from the installing receipt instead.
If rc = 0 Then
  If Not WaitForScriptStart(FindArgument("-AttemptId"), 30000) Then
    FailAndQuit 0, "ShellExecute did not return a valid PowerShell process id and the script did not start within 30 seconds"
  End If
End If
