@echo off
setlocal
cd /d "%~dp0"
for /f "delims=" %%v in ('node -p "require('./package.json').version"') do set VER=%%v
if "%VER%"=="" (
  echo Could not read version from package.json
  exit /b 1
)
echo Building FreakLauncher %VER% ...
set CSC_IDENTITY_AUTO_DISCOVERY=false
call .\node_modules\.bin\electron-builder.cmd --win --config.win.signAndEditExecutable=false
if errorlevel 1 exit /b 1
set PATH=%PATH%;C:\Program Files\GitHub CLI
gh release view v%VER% -R mcbananchik42/omni-launcher >nul 2>&1
if not errorlevel 1 (
  echo Release v%VER% already exists on GitHub.
  exit /b 1
)
echo Publishing GitHub release v%VER% ...
gh release create v%VER% "dist\FreakLauncher-%VER%-portable.exe" -R mcbananchik42/omni-launcher --title "FreakLauncher %VER%" --notes "FreakLauncher %VER%"
if errorlevel 1 exit /b 1
echo Done: release v%VER% published. Players will get the update automatically.
exit /b 0
