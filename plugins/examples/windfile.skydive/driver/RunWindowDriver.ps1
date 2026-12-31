# Fixed, non-interactive managed helper. No dynamic script from the model.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
  $framework = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319'
  if (-not (Test-Path (Join-Path $framework 'WPF\UIAutomationClient.dll'))) {
    $framework = Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319'
  }
  $refs = @('System.dll','System.Core.dll','System.Drawing.dll','System.Windows.Forms.dll','System.Web.Extensions.dll',
    (Join-Path $framework 'WPF\UIAutomationClient.dll'),
    (Join-Path $framework 'WPF\UIAutomationTypes.dll'),
    (Join-Path $framework 'WPF\WindowsBase.dll'))
  $dll = Join-Path $PSScriptRoot 'SkydiveWindowDriver.dll'
  if (Test-Path -LiteralPath $dll -PathType Leaf) {
    if ((Get-FileHash -LiteralPath $dll -Algorithm SHA256).Hash.ToLowerInvariant() -ne '70ea394219ab576c527bb70eaf887dbe17cb742c2f79e7c7aa6f81f8e7a1703e') {
      throw 'Bundled native helper checksum mismatch; refuse to load.'
    }
    Add-Type -Path $dll
  } else {
    # Source-only development copy. Normal packages include the compiled DLL.
    Add-Type -Path (Join-Path $PSScriptRoot 'WindowDriver.cs') -ReferencedAssemblies $refs
  }
  [SkydiveWindowDriver]::Run()
} catch {
  # Keep stdout structured and never write a command, prompt or raw frame.
  [Console]::WriteLine('{"fatal":"WINDOW_DRIVER_START_FAILED"}')
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
