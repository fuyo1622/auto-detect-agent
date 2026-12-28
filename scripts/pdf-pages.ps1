# Draws the pages of a PDF as pictures (001.jpg, 002.jpg, ...) with the PDF support that is part of Windows, for
# agents that take pictures but no PDFs. Prints {"pages":<in the file>,"made":<drawn>}. Text is ASCII only: Windows
# PowerShell reads a file without a byte order mark in the PC's own code page.
param([Parameter(Mandatory)][string]$File, [Parameter(Mandatory)][string]$Out, [int]$Max = 40, [int]$Width = 1200)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapEncoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$one = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 }
$asTask = @($one | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
$asAction = @($one | Where-Object { !$_.IsGenericMethod })[0]
function Wait-Op($op, $type) {
  $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  $t.Wait()
  $t.Result
}
try {
  $f = Wait-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync($File)) ([Windows.Storage.StorageFile])
  $doc = Wait-Op ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($f)) ([Windows.Data.Pdf.PdfDocument])
  $folder = Wait-Op ([Windows.Storage.StorageFolder]::GetFolderFromPathAsync($Out)) ([Windows.Storage.StorageFolder])
  $n = [Math]::Min($Max, $doc.PageCount)
  for ($i = 0; $i -lt $n; $i++) {
    $page = $doc.GetPage($i)
    $o = New-Object Windows.Data.Pdf.PdfPageRenderOptions
    $o.DestinationWidth = $Width
    $o.BitmapEncoderId = [Windows.Graphics.Imaging.BitmapEncoder]::JpegEncoderId
    $img = Wait-Op ($folder.CreateFileAsync(('{0:d3}.jpg' -f ($i + 1)), 'ReplaceExisting')) ([Windows.Storage.StorageFile])
    $s = Wait-Op ($img.OpenAsync('ReadWrite')) ([Windows.Storage.Streams.IRandomAccessStream])
    $asAction.Invoke($null, @($page.RenderToStreamAsync($s, $o))).Wait()
    ([System.IDisposable]$s).Dispose()
    ([System.IDisposable]$page).Dispose()
  }
  Write-Output ('{"pages":' + $doc.PageCount + ',"made":' + $n + '}')
} catch {
  $e = $_.Exception
  while ($e.InnerException) { $e = $e.InnerException }
  # 0x8007052B: wrong password, which is how a protected file shows.
  Write-Output ('{"error":"' + $(if ($e.HResult -eq -2147023573) { 'password' } else { 'unreadable' }) + '","code":' + $e.HResult + '}')
  exit 1
}
