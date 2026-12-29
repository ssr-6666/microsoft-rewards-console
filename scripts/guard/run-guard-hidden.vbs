Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
projectRoot = fso.GetParentFolderName(fso.GetParentFolderName(scriptDir))
guardScript = projectRoot & "\scripts\guard\daily-guard.js"

nodeExe = ""
candidates = Array( _
    projectRoot & "\runtime\node.exe", _
    projectRoot & "\node.exe", _
    shell.ExpandEnvironmentStrings("%APPDATA%\fnm\aliases\default\node.exe"), _
    shell.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe"), _
    shell.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe") _
)

For Each c In candidates
    If fso.FileExists(c) Then
        nodeExe = """" & c & """"
        Exit For
    End If
Next

If nodeExe = "" Then
    nodeExe = "node.exe"
End If

If Not fso.FileExists(guardScript) Then
    WScript.Quit 1
End If

shell.CurrentDirectory = projectRoot
exitCode = shell.Run(nodeExe & " """ & guardScript & """", 0, True)
WScript.Quit exitCode
