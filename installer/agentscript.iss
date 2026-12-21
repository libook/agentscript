; AgentScript host installer for Windows x64 (ADR-0026 / ADR-0027).
; Built by the GitHub Actions release workflow with Inno Setup 6 ISCC:
;   ISCC.exe installer\agentscript.iss /DAppVersion=0.7.4
; Behavior:
;   - Always installs per-user to %LOCALAPPDATA%\Programs\AgentScript (no admin rights, no directory prompt).
;   - Optional task (checked by default): run "<app>\agentscript.exe skill install", which installs
;     or updates the embedded skill at ~/.agents/skills/agentscript (never overwrites unrelated directories).
;   - The installer writes the current user's uninstall entry and never edits PATH.
; Keep this file ASCII-only so a .iss without BOM is never misread under another code page.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif

#define AppName "AgentScript"
#define AppPublisher "AgentScript contributors"
#define AppURL "https://github.com/libook/agentscript"

[Setup]
AppId={{7C6B2E4A-9D41-4F8B-A3E5-2B8C0D6F1A74}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL={#AppURL}
AppSupportURL={#AppURL}/issues
AppUpdatesURL={#AppURL}/releases
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
DefaultDirName={localappdata}\Programs\AgentScript
DisableDirPage=yes
UsePreviousAppDir=no
DisableProgramGroupPage=yes
OutputBaseFilename=agentscript-windows-x64-setup
OutputDir=..\dist\release
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName={#AppName}
UninstallDisplayIcon={app}\agentscript.exe
CloseApplications=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "registerskill"; Description: "Register the AgentScript skill for the current user (~/.agents/skills/agentscript; installs or updates, skips unrelated directories)"; GroupDescription: "Optional:"; Flags: checkedonce

[Files]
Source: "..\target\release\agentscript.exe"; DestDir: "{app}"; Flags: ignoreversion

[Run]
Filename: "{app}\agentscript.exe"; Parameters: "skill install"; Flags: runhidden waituntilterminated; Tasks: registerskill; StatusMsg: "Installing or updating the AgentScript skill..."

[Code]
