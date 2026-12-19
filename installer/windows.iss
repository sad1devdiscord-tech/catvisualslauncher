#ifndef LauncherVersion
  #error LauncherVersion must be defined by the build
#endif

[Setup]
AppId=CatVisuals.Launcher
AppName=Cat Visuals Launcher
AppVersion={#LauncherVersion}
AppPublisher=Cat Visuals
AppPublisherURL=https://catvisuals.ru/
DefaultDirName={localappdata}\Programs\Cat Visuals Launcher
DefaultGroupName=Cat Visuals Launcher
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\dist\installer
OutputBaseFilename=CatVisuals-Setup
SetupIconFile=..\assets\icon.ico
UninstallDisplayIcon={app}\CatVisuals.exe
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes

[Languages]
Name: "russian"; MessagesFile: "compiler:Languages\Russian.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[Files]
Source: "..\dist\CatVisuals-win32-x64\*"; DestDir: "{app}"; Excludes: "launcher-config.json"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\launcher-config.example.json"; DestDir: "{app}"; DestName: "launcher-config.json"; Flags: onlyifdoesntexist uninsneveruninstall

[Icons]
Name: "{autoprograms}\Cat Visuals Launcher"; Filename: "{app}\CatVisuals.exe"

[Run]
Filename: "{app}\CatVisuals.exe"; Description: "{cm:LaunchProgram,Cat Visuals Launcher}"; Flags: nowait postinstall skipifsilent
