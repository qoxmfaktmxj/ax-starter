param([Parameter(Mandatory=$true)][guid]$RoomId, [Parameter(Mandatory=$true)][int]$AppProcess)
$ErrorActionPreference = 'Stop'
# Add-Type은 .NET 참조를 사용한다. 이 검사 프로세스의 MSVC 라이브러리 검색 경로를 비운다.
$env:LIB=$null
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("53e31837-6600-4a81-9395-75cffe746f94"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAxToastActivation {
    void Activate([MarshalAs(UnmanagedType.LPWStr)] string app, [MarshalAs(UnmanagedType.LPWStr)] string args, IntPtr data, uint count);
}
public static class AxToastTest {
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
    public static void Activate(string args) {
        var id = new Guid("32989f1a-9ad9-4911-a09e-dfcc8fe13f1d");
        var callback = (IAxToastActivation)Activator.CreateInstance(Type.GetTypeFromCLSID(id));
        try { callback.Activate("com.axstarter.workspace.test", args, IntPtr.Zero, 0); }
        finally { Marshal.ReleaseComObject(callback); }
    }
}
"@
$hwnd=(Get-Process -Id $AppProcess).MainWindowHandle
if (!$hwnd) {throw '시험 창이 없습니다.'}
$history=[Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]::History
$notice=$history.GetHistory('com.axstarter.workspace.test') | Where-Object { $_.Tag -eq $RoomId.ToString() } | Select-Object -First 1
if (!$notice) {throw '현재 방 알림이 없습니다.'}
$argsValue=([xml]$notice.Content.GetXml()).toast.launch
if (!$argsValue.EndsWith('/'+$RoomId.ToString())) {throw '다른 방 알림입니다.'}
[void][AxToastTest]::ShowWindow($hwnd,6)
if (![AxToastTest]::IsIconic($hwnd)) {throw '창이 최소화되지 않았습니다.'}
[AxToastTest]::Activate($argsValue)
for($i=0;$i -lt 50 -and [AxToastTest]::IsIconic($hwnd);$i++){Start-Sleep -Milliseconds 100}
if ([AxToastTest]::IsIconic($hwnd)) {throw '알림을 실행해도 창이 복원되지 않았습니다.'}
