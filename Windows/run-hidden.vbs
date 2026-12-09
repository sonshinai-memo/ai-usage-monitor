' Starts the given program with arguments and NO window, then waits for it to finish.
' Task Scheduler would otherwise flash a console window on every run.
' Usage: wscript.exe //B //NoLogo run-hidden.vbs "C:\path\node.exe" "C:\path\monitor.mjs" sync
Option Explicit
Dim args, i, cmd
Set args = WScript.Arguments
If args.Count = 0 Then WScript.Quit 2
cmd = ""
For i = 0 To args.Count - 1
  cmd = cmd & Chr(34) & args(i) & Chr(34) & " "
Next
WScript.Quit CreateObject("WScript.Shell").Run(Trim(cmd), 0, True)
