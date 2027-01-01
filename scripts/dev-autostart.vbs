Option Explicit

If WScript.Arguments.Count = 1 Then
  If WScript.Arguments(0) = "--probe" Then WScript.Quit 0
End If
If WScript.Arguments.Count <> 3 Then WScript.Quit 2

Dim shell, processEnvironment, nodePath, npmCliPath, projectRoot, command, exitCode
Dim variableEntry, variablePresent
Set shell = CreateObject("WScript.Shell")
Set processEnvironment = shell.Environment("Process")
nodePath = WScript.Arguments(0)
npmCliPath = WScript.Arguments(1)
projectRoot = WScript.Arguments(2)
shell.CurrentDirectory = projectRoot

command = Quote(nodePath) & " " & Quote(npmCliPath) & " --prefix " & Quote(projectRoot) & " run dev"
On Error Resume Next
Err.Clear
variablePresent = False
For Each variableEntry In processEnvironment
  If LCase(Left(variableEntry, Len("ELECTRON_RUN_AS_NODE="))) = "electron_run_as_node=" Then variablePresent = True
Next
If Err.Number <> 0 Then WScript.Quit 1
If variablePresent Then
  Err.Clear
  processEnvironment.Remove "ELECTRON_RUN_AS_NODE"
  If Err.Number <> 0 Then WScript.Quit 1
End If
Err.Clear
variablePresent = False
For Each variableEntry In processEnvironment
  If LCase(Left(variableEntry, Len("ELECTRON_RUN_AS_NODE="))) = "electron_run_as_node=" Then variablePresent = True
Next
If Err.Number <> 0 Then WScript.Quit 1
If variablePresent Then WScript.Quit 1
Err.Clear
exitCode = shell.Run(command, 0, True)
If Err.Number <> 0 Then WScript.Quit 1
WScript.Quit exitCode

Function Quote(value)
  Quote = Chr(34) & value & Chr(34)
End Function
