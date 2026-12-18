@echo off
rem ============================================================================
rem Fush MCP - Native Launcher install (HKCU, no admin needed)
rem
rem What it does:
rem   1) Generates native-messaging-host.json from native-messaging-host.json.template,
rem      filling in THIS machine's absolute path to native-host.cmd.
rem      Why: a native messaging manifest must contain an absolute path, so the
rem      repo must NOT ship one -- otherwise it only ever works on the machine it
rem      was generated on.
rem   2) Registers that JSON for Edge + Chrome (HKCU = current user, no admin).
rem
rem Usage:
rem   install-native-launcher.bat                   generate + register
rem   install-native-launcher.bat --generate-only   generate only, NO registry write
rem   install-native-launcher.bat --uninstall       remove HKCU Edge/Chrome registrations
rem   install-native-launcher.bat --quiet           no pause (for scripting / CI)
rem   (--quiet may be combined with any mode; -Quiet / --no-pause are aliases)
rem
rem Re-run this whenever the project folder moves.
rem ============================================================================
setlocal
set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
set "HOST_JSON=%ROOT%\native-messaging-host.json"
set "MODE=install"
set "QUIET=0"

:parse_args
if "%~1"=="" goto :args_done
if /I "%~1"=="--generate-only" goto :arg_generate
if /I "%~1"=="--uninstall" goto :arg_uninstall
if /I "%~1"=="--quiet" goto :arg_quiet
if /I "%~1"=="-Quiet" goto :arg_quiet
if /I "%~1"=="--no-pause" goto :arg_quiet
if /I "%~1"=="--help" goto :help
if /I "%~1"=="-h" goto :help
goto :bad_arg

:arg_generate
if "%MODE%"=="uninstall" goto :bad_combo
set "MODE=generate"
goto :next_arg

:arg_uninstall
if "%MODE%"=="generate" goto :bad_combo
set "MODE=uninstall"
goto :next_arg

:arg_quiet
set "QUIET=1"
goto :next_arg

:next_arg
shift
goto :parse_args

:bad_arg
echo [x] Unknown argument: "%~1"
echo Run install-native-launcher.bat --help for usage.
exit /b 2

:bad_combo
echo [x] Conflicting modes: --generate-only and --uninstall cannot be combined.
exit /b 2

:args_done
if "%MODE%"=="uninstall" goto :do_uninstall

echo [1/2] Generating native-messaging-host.json from template...
rem UTF8Encoding($false) = UTF-8 WITHOUT BOM. PowerShell 5.1's Set-Content -Encoding UTF8
rem would add a BOM; Chrome/Edge's native messaging parser expects plain UTF-8.
rem Path is taken from $env:ROOT so this file never hardcodes a directory.
powershell -NoProfile -Command "$root = $env:ROOT; $tpl = Join-Path $root 'native-messaging-host.json.template'; $out = Join-Path $root 'native-messaging-host.json'; if (-not (Test-Path $tpl)) { Write-Host ('  [x] template not found: ' + $tpl); exit 1 }; $hostCmd = (Join-Path $root 'native-host.cmd'); if (-not (Test-Path $hostCmd)) { Write-Host ('  [x] native-host.cmd not found: ' + $hostCmd); exit 1 }; $esc = $hostCmd.Replace('\', '\\'); $text = [System.IO.File]::ReadAllText($tpl, [System.Text.Encoding]::UTF8); if ($text -notmatch '__ADB_NATIVE_HOST_PATH__') { Write-Host '  [x] template is missing the __ADB_NATIVE_HOST_PATH__ placeholder'; exit 1 }; $text = $text.Replace('__ADB_NATIVE_HOST_PATH__', $esc); [System.IO.File]::WriteAllText($out, $text, (New-Object System.Text.UTF8Encoding($false))); if (-not (Test-Path $out)) { exit 1 }; Write-Host ('  [ok] ' + $out)"
if errorlevel 1 (
  echo.
  echo [x] Failed to generate the manifest. Nothing was registered.
  call :maybe_pause
  exit /b 1
)

if "%MODE%"=="generate" goto :generate_only

echo [2/2] Registering with Edge + Chrome (HKCU)...
rem V4.9.38 (batch-4 audit D-07): check errorlevel. A failed write must not print "Done".
set "REG_FAIL=0"
powershell -NoProfile -Command "New-Item -Path 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.adb.http_launcher' -Force | Out-Null; Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.adb.http_launcher' -Name '(default)' -Value $env:HOST_JSON"
if errorlevel 1 set "REG_FAIL=1"
powershell -NoProfile -Command "New-Item -Path 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.adb.http_launcher' -Force | Out-Null; Set-ItemProperty -Path 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.adb.http_launcher' -Name '(default)' -Value $env:HOST_JSON"
if errorlevel 1 set "REG_FAIL=1"
if "%REG_FAIL%"=="1" goto :reg_failed

rem V4.9.51 (2026-12-18): readback verify both HKCU values == current manifest path.
powershell -NoProfile -Command "$want = $env:HOST_JSON; $keys = @('HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.adb.http_launcher','HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.adb.http_launcher'); $bad = @(); foreach ($k in $keys) { $v = $null; try { $v = (Get-ItemProperty -Path $k -ErrorAction Stop).'(default)' } catch {}; if ($v -ne $want) { $bad += $k } }; if ($bad.Count -gt 0) { Write-Host ('  [x] readback mismatch: ' + ($bad -join ', ')); exit 1 }; Write-Host '  [ok] readback verified: Edge + Chrome registry values match current manifest path'"
if errorlevel 1 goto :reg_failed

echo Done. Registered for Edge + Chrome (current user). Re-run if the project folder moves.
echo NOTE: if the extension ID ever changes, update allowed_origins in the .template first.
goto :done_ok

:generate_only
echo.
echo [2/2] Skipped --generate-only: no registry write.
echo ----- generated manifest -----
type "%HOST_JSON%"
echo -------------------------------
goto :done_no_pause

:do_uninstall
echo [uninstall] Removing HKCU native-host registrations for Edge + Chrome...
set "UNINSTALL_FAIL=0"
powershell -NoProfile -Command "$keys = @('HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.adb.http_launcher','HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.adb.http_launcher'); foreach ($k in $keys) { if (Test-Path $k) { Remove-Item -Path $k -Recurse -Force -ErrorAction Stop } }"
if errorlevel 1 set "UNINSTALL_FAIL=1"
if "%UNINSTALL_FAIL%"=="1" goto :uninstall_failed
powershell -NoProfile -Command "$keys = @('HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.adb.http_launcher','HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.adb.http_launcher'); $left = @(); foreach ($k in $keys) { if (Test-Path $k) { $left += $k } }; if ($left.Count -gt 0) { Write-Host ('  [x] still registered: ' + ($left -join ', ')); exit 1 }; Write-Host '  [ok] readback verified: Edge + Chrome registrations removed'"
if errorlevel 1 goto :uninstall_failed
echo Done. Uninstalled native host registrations for Edge + Chrome. The manifest file was left in place.
goto :done_ok

:reg_failed
echo.
echo [x] Registry write failed for at least one browser -- the native launcher will NOT auto-start.
echo     Check with: reg query "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.adb.http_launcher"
echo     Group policy can block HKCU writes; in that case nothing was registered.
call :maybe_pause
exit /b 1

:uninstall_failed
echo.
echo [x] Failed to remove at least one native-host registration. Check HKCU permissions and retry.
call :maybe_pause
exit /b 1

:help
echo Usage:
echo   install-native-launcher.bat                   generate + register
echo   install-native-launcher.bat --generate-only   generate only, NO registry write
echo   install-native-launcher.bat --uninstall       remove HKCU Edge/Chrome registrations
echo   install-native-launcher.bat --quiet           no pause (combine with any mode)
goto :done_no_pause

:done_no_pause
exit /b 0

:done_ok
call :maybe_pause
exit /b 0

:maybe_pause
if "%QUIET%"=="0" pause
exit /b 0
