param(
  [ValidateSet('inspect','open-import','open-map-items','open-company-master','open-item-master','check-file','import-file','create-company','create-item','click-button')]
  [string]$Action = 'inspect',
  [string]$CsvPath = '',
  [ValidateSet('Samarth','CGMktg','Medica','Allied','Marg','Orion','Prompt','CareSoft')]
  [string]$Format = 'Samarth',
  [string]$SupplierCode = '',
  [string]$CompanyCode = '',
  [string]$CompanyName = '',
  [string]$ItemDesc = '',
  [string]$ItemType = 'TAB',
  [string]$Category = 'ETHICAL',
  [string]$Manufacturer = '',
  [string]$Packing = '',
  [switch]$Commit,
  [string]$ButtonText = '',
  [string]$OutFile = ''
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class SamarthW32 {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int m);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern int GetClassName(IntPtr h, StringBuilder s, int m);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, string l);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, StringBuilder l);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, string l, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, StringBuilder l, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);

  public const uint WM_COMMAND = 0x0111;
  public const uint WM_SETTEXT = 0x000C;
  public const uint WM_GETTEXT = 0x000D;
  public const uint WM_GETTEXTLENGTH = 0x000E;
  public const uint BM_CLICK = 0x00F5;
  public const uint BM_GETCHECK = 0x00F0;
  public const uint SMTO_ABORTIFHUNG = 0x0002;

  public static string Text(IntPtr h) {
    IntPtr lenPtr;
    if (SendMessageTimeout(h, WM_GETTEXTLENGTH, IntPtr.Zero, IntPtr.Zero, SMTO_ABORTIFHUNG, 250, out lenPtr) != IntPtr.Zero) {
      int len = lenPtr.ToInt32();
      if (len > 0 && len < 8192) {
        var sb = new StringBuilder(len + 2);
        IntPtr copied;
        if (SendMessageTimeout(h, WM_GETTEXT, (IntPtr)(len + 1), sb, SMTO_ABORTIFHUNG, 250, out copied) != IntPtr.Zero) {
          return sb.ToString();
        }
      }
      return "";
    }
    var fallback = new StringBuilder(512);
    GetWindowText(h, fallback, 512);
    return fallback.ToString();
  }
  public static string Cls(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
  public static RECT Rect(IntPtr h) { RECT r; GetWindowRect(h, out r); return r; }
}
"@

$FormatLabels = @{
  'Samarth'  = 'Samarth Software (CSV)'
  'CGMktg'   = 'C G Mktg (CSV)'
  'Medica'   = 'Medica (CSV)'
  'Allied'   = 'Allied (CSV)'
  'Marg'     = 'Marg (CSV)'
  'Orion'    = 'Orion (CSV)'
  'Prompt'   = 'Prompt (CSV)'
  'CareSoft' = 'CareSoft (CSV)'
}

$MenuIds = @{
  'open-import'         = 91
  'open-map-items'      = 92
  'open-company-master' = 5
  'open-item-master'    = 10
}

function Emit([object]$obj) {
  $json = $obj | ConvertTo-Json -Depth 6
  if ($OutFile) {
    [System.IO.File]::WriteAllText($OutFile, $json, [System.Text.Encoding]::UTF8)
  } else {
    Write-Output $json
  }
}

function Get-SamarthProc {
  $p = Get-Process -Name 'ssretail_gst' -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $p) { throw 'ssretail_gst.exe is not running in this desktop session.' }
  return $p
}

function Get-TopWindows([uint32]$targetPid) {
  $list = New-Object 'System.Collections.Generic.List[IntPtr]'
  [SamarthW32]::EnumWindows({
    param($h, $l)
    $wp = [uint32]0
    [void][SamarthW32]::GetWindowThreadProcessId($h, [ref]$wp)
    if ($wp -eq $targetPid -and [SamarthW32]::IsWindowVisible($h)) { $list.Add($h) }
    return $true
  }, [IntPtr]::Zero) | Out-Null
  return $list
}

function Get-ChildInfo([IntPtr]$parent) {
  $kids = New-Object 'System.Collections.Generic.List[object]'
  [SamarthW32]::EnumChildWindows($parent, {
    param($ch, $l)
    if ([SamarthW32]::IsWindowVisible($ch)) {
      $r = [SamarthW32]::Rect($ch)
      $kids.Add([pscustomobject]@{
        hwnd    = $ch.ToInt64()
        cls     = [SamarthW32]::Cls($ch)
        text    = [SamarthW32]::Text($ch)
        enabled = [SamarthW32]::IsWindowEnabled($ch)
        left    = $r.Left
        top     = $r.Top
        width   = ($r.Right - $r.Left)
        height  = ($r.Bottom - $r.Top)
      })
    }
    return $true
  }, [IntPtr]::Zero) | Out-Null
  return $kids
}

function Find-MdiWindow([uint32]$targetPid) {
  foreach ($w in (Get-TopWindows $targetPid)) {
    if ([SamarthW32]::Cls($w) -eq 'ThunderRT6MDIForm') { return $w }
  }
  return [IntPtr]::Zero
}

function Find-ImportDialog([uint32]$targetPid) {
  foreach ($w in (Get-TopWindows $targetPid)) {
    if ([SamarthW32]::Text($w) -match 'Import purchase data') { return $w }
  }
  return [IntPtr]::Zero
}

function Get-Popups([uint32]$targetPid) {
  $popups = @()
  foreach ($w in (Get-TopWindows $targetPid)) {
    if ([SamarthW32]::Cls($w) -eq '#32770') {
      $kids = Get-ChildInfo $w
      $popups += [pscustomobject]@{
        hwnd    = $w.ToInt64()
        title   = [SamarthW32]::Text($w)
        texts   = @($kids | Where-Object { $_.cls -eq 'Static' -and $_.text } | ForEach-Object { $_.text })
        buttons = @($kids | Where-Object { $_.cls -eq 'Button' } | ForEach-Object { [pscustomobject]@{ hwnd = $_.hwnd; text = $_.text } })
      }
    }
  }
  return $popups
}

function Get-ImportFields([IntPtr]$dlg) {
  $kids = Get-ChildInfo $dlg
  $boxes = @($kids | Where-Object { $_.cls -eq 'ThunderRT6TextBox' } | Sort-Object top, left)
  # Verified against SS_GST2.0 Import purchase data layout:
  # Row 1 (y~266): SupplierCode (left, narrow), SupplierName (right, wide)
  # Row 2 (y~298): FileName (full width)
  # Row 3 (y~333): BillNumber
  # Row 4 (y~356): BillDate
  # Row 5 (y~379): RecdDate
  $map = [ordered]@{}
  if ($boxes.Count -ge 6) {
    $map.supplier_code = $boxes[0]
    $map.supplier_name = $boxes[1]
    $map.file_name     = $boxes[2]
    $map.bill_number   = $boxes[3]
    $map.bill_date     = $boxes[4]
    $map.recd_date     = $boxes[5]
  }
  return @{
    kids    = $kids
    boxes   = $boxes
    fields  = $map
    radios  = @($kids | Where-Object { $_.cls -eq 'ThunderRT6OptionButton' })
    buttons = @($kids | Where-Object { $_.cls -eq 'ThunderRT6CommandButton' })
  }
}

try {
  $proc = Get-SamarthProc
  $tpid = [uint32]$proc.Id
  $mdi = Find-MdiWindow $tpid

  if ($Action -eq 'inspect') {
    $topOut = @()
    foreach ($w in (Get-TopWindows $tpid)) {
      $kids = Get-ChildInfo $w
      $topOut += [pscustomobject]@{
        hwnd  = $w.ToInt64()
        cls   = [SamarthW32]::Cls($w)
        title = [SamarthW32]::Text($w)
        kids  = @($kids | Sort-Object top, left | Select-Object -First 120)
      }
    }
    Emit ([pscustomobject]@{ ok = $true; pid = $tpid; windows = $topOut })
    exit 0
  }

  if ($MenuIds.ContainsKey($Action)) {
    if ($mdi -eq [IntPtr]::Zero) { throw 'Samarth main window (ThunderRT6MDIForm) not found.' }
    $id = [int]$MenuIds[$Action]
    [void][SamarthW32]::PostMessage($mdi, [SamarthW32]::WM_COMMAND, [IntPtr]$id, [IntPtr]::Zero)
    Start-Sleep -Seconds 2
    $topOut = @()
    foreach ($w in (Get-TopWindows $tpid)) {
      $kids = Get-ChildInfo $w
      $topOut += [pscustomobject]@{
        hwnd  = $w.ToInt64()
        cls   = [SamarthW32]::Cls($w)
        title = [SamarthW32]::Text($w)
        kids  = @($kids | Sort-Object top, left | Select-Object -First 120)
      }
    }
    Emit ([pscustomobject]@{ ok = $true; action = $Action; menu_id = $id; windows = $topOut })
    exit 0
  }

  if ($Action -eq 'check-file' -or $Action -eq 'import-file') {
    if (-not $CsvPath -or -not (Test-Path $CsvPath)) { throw "CSV file not found: $CsvPath" }
    $dlg = Find-ImportDialog $tpid
    if ($dlg -eq [IntPtr]::Zero) {
      if ($mdi -eq [IntPtr]::Zero) { throw 'Samarth main window not found.' }
      [void][SamarthW32]::PostMessage($mdi, [SamarthW32]::WM_COMMAND, [IntPtr]91, [IntPtr]::Zero)
      for ($i = 0; $i -lt 10; $i++) {
        Start-Sleep -Milliseconds 500
        $dlg = Find-ImportDialog $tpid
        if ($dlg -ne [IntPtr]::Zero) { break }
      }
    }
    if ($dlg -eq [IntPtr]::Zero) { throw 'Could not open Import purchase data dialog.' }

    $ui = Get-ImportFields $dlg
    if ($ui.boxes.Count -lt 6) { throw "Unexpected Import purchase data layout: found $($ui.boxes.Count) textboxes." }

    # Select format radio button
    $targetLabel = $FormatLabels[$Format]
    $radio = $ui.radios | Where-Object { $_.text -eq $targetLabel } | Select-Object -First 1
    if (-not $radio) { throw "Format option button not found: $targetLabel" }
    [void][SamarthW32]::PostMessage([IntPtr]$radio.hwnd, [SamarthW32]::BM_CLICK, [IntPtr]::Zero, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 300

    # Set optional supplier code
    if ($SupplierCode) {
      $resPtr = [IntPtr]::Zero
      [void][SamarthW32]::SendMessageTimeout([IntPtr]$ui.fields.supplier_code.hwnd, [SamarthW32]::WM_SETTEXT, [IntPtr]::Zero, $SupplierCode, [SamarthW32]::SMTO_ABORTIFHUNG, 500, [ref]$resPtr)
      Start-Sleep -Milliseconds 200
    }

    # Set CSV file path
    $resPtr2 = [IntPtr]::Zero
    [void][SamarthW32]::SendMessageTimeout([IntPtr]$ui.fields.file_name.hwnd, [SamarthW32]::WM_SETTEXT, [IntPtr]::Zero, $CsvPath, [SamarthW32]::SMTO_ABORTIFHUNG, 500, [ref]$resPtr2)
    Start-Sleep -Milliseconds 250

    # Click Check file (always first!)
    $checkBtn = $ui.buttons | Where-Object { $_.text -match 'Check file' } | Select-Object -First 1
    if (-not $checkBtn) { throw 'Check file button not found.' }
    [void][SamarthW32]::PostMessage([IntPtr]$checkBtn.hwnd, [SamarthW32]::BM_CLICK, [IntPtr]::Zero, [IntPtr]::Zero)
    Start-Sleep -Seconds 2

    $popups = Get-Popups $tpid
    $after = Get-ImportFields $dlg
    $importBtn = $after.buttons | Where-Object { $_.text -match 'Import Purchase' } | Select-Object -First 1

    if ($Action -eq 'import-file' -and $popups.Count -eq 0 -and $importBtn -and $importBtn.enabled) {
      [void][SamarthW32]::PostMessage([IntPtr]$importBtn.hwnd, [SamarthW32]::BM_CLICK, [IntPtr]::Zero, [IntPtr]::Zero)
      Start-Sleep -Seconds 3
      $popups = Get-Popups $tpid
      $after = Get-ImportFields $dlg
    }

    Emit ([pscustomobject]@{
      ok            = $true
      action        = $Action
      format        = $targetLabel
      csv_path      = $CsvPath
      supplier_code = $after.fields.supplier_code.text
      supplier_name = $after.fields.supplier_name.text
      file_name     = $after.fields.file_name.text
      bill_number   = $after.fields.bill_number.text
      bill_date     = $after.fields.bill_date.text
      recd_date     = $after.fields.recd_date.text
      import_enabled = [bool]($importBtn -and $importBtn.enabled)
      popups        = $popups
    })
    exit 0
  }

  if ($Action -eq 'create-company') {
    if (-not $CompanyName) { throw '-CompanyName is required.' }
    if (-not $CompanyCode) {
      $clean = ($CompanyName.ToUpper() -replace '[^A-Z]', '')
      $prefix = if ($clean.Length -ge 2) { $clean.Substring(0, 2) } else { 'CO' }
      $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
      $rand = -join (1..3 | ForEach-Object { $chars[(Get-Random -Maximum $chars.Length)] })
      $CompanyCode = "$prefix$rand"
    }
    if ($mdi -eq [IntPtr]::Zero) { throw 'Samarth main window not found.' }
    [void][SamarthW32]::PostMessage($mdi, [SamarthW32]::WM_COMMAND, [IntPtr]5, [IntPtr]::Zero)
    Start-Sleep -Seconds 1
    $form = $null
    foreach ($w in (Get-TopWindows $tpid)) {
      if ([SamarthW32]::Text($w) -match 'Company Master') { $form = $w; break }
    }
    if (-not $form) {
      $kidsMdi = Get-ChildInfo $mdi
      $form = ($kidsMdi | Where-Object { $_.cls -eq 'ThunderRT6FormDC' -and $_.text -match 'Company Master' } | Select-Object -First 1)
      if ($form) { $form = [IntPtr]$form.hwnd }
    }
    if (-not $form) { throw 'Could not locate Company Master form.' }
    $kids = Get-ChildInfo $form
    $boxes = @($kids | Where-Object { $_.cls -eq 'ThunderRT6TextBox' } | Sort-Object top, left)
    if ($boxes.Count -lt 2) { throw "Unexpected Company Master layout: found $($boxes.Count) textboxes." }
    # Verified from SS_GST2.0 Company Master screenshot: boxes[0]=Code, boxes[1]=Name
    $resA = [IntPtr]::Zero
    if ($Commit) {
      $newBtn = $kids | Where-Object { $_.cls -eq 'ThunderRT6CommandButton' -and ($_.text -replace '&','').Trim() -eq 'New' } | Select-Object -First 1
      if ($newBtn) {
        [void][SamarthW32]::PostMessage([IntPtr]$newBtn.hwnd, [SamarthW32]::BM_CLICK, [IntPtr]::Zero, [IntPtr]::Zero)
        Start-Sleep -Milliseconds 500
      }
      [void][SamarthW32]::SendMessageTimeout([IntPtr]$boxes[0].hwnd, [SamarthW32]::WM_SETTEXT, [IntPtr]::Zero, $CompanyCode, [SamarthW32]::SMTO_ABORTIFHUNG, 500, [ref]$resA)
      [void][SamarthW32]::SendMessageTimeout([IntPtr]$boxes[1].hwnd, [SamarthW32]::WM_SETTEXT, [IntPtr]::Zero, $CompanyName, [SamarthW32]::SMTO_ABORTIFHUNG, 500, [ref]$resA)
      Start-Sleep -Milliseconds 300
      $kidsAfter = Get-ChildInfo $form
      $saveBtn = $kidsAfter | Where-Object { $_.cls -eq 'ThunderRT6CommandButton' -and ($_.text -replace '&','').Trim() -match '^(Save|OK)$' } | Select-Object -First 1
      $saved = $false
      if ($saveBtn -and $saveBtn.enabled) {
        [void][SamarthW32]::PostMessage([IntPtr]$saveBtn.hwnd, [SamarthW32]::BM_CLICK, [IntPtr]::Zero, [IntPtr]::Zero)
        Start-Sleep -Milliseconds 800
        $saved = $true
      }
      Emit ([pscustomobject]@{ ok = $true; action = 'create-company'; dry_run = $false; saved = $saved; code = $CompanyCode; name = $CompanyName; popups = (Get-Popups $tpid) })
    } else {
      Emit ([pscustomobject]@{ ok = $true; action = 'create-company'; dry_run = $true; code = $CompanyCode; name = $CompanyName; code_hwnd = $boxes[0].hwnd; name_hwnd = $boxes[1].hwnd })
    }
    exit 0
  }

  if ($Action -eq 'create-item') {
    if (-not $ItemDesc) { throw '-ItemDesc is required.' }
    if ($mdi -eq [IntPtr]::Zero) { throw 'Samarth main window not found.' }
    [void][SamarthW32]::PostMessage($mdi, [SamarthW32]::WM_COMMAND, [IntPtr]10, [IntPtr]::Zero)
    Start-Sleep -Seconds 1
    $form = $null
    foreach ($w in (Get-TopWindows $tpid)) {
      if ([SamarthW32]::Text($w) -match 'Item Master') { $form = $w; break }
    }
    if (-not $form) {
      $kidsMdi = Get-ChildInfo $mdi
      $hit = ($kidsMdi | Where-Object { $_.cls -eq 'ThunderRT6FormDC' -and $_.text -match 'Item Master' } | Select-Object -First 1)
      if ($hit) { $form = [IntPtr]$hit.hwnd }
    }
    if (-not $form) { throw 'Could not locate Item Master form.' }
    $kids = Get-ChildInfo $form
    $boxes = @($kids | Where-Object { $_.cls -eq 'ThunderRT6TextBox' } | Sort-Object top, left)
    $combos = @($kids | Where-Object { $_.cls -eq 'ThunderRT6ComboBox' } | Sort-Object top, left)
    Emit ([pscustomobject]@{
      ok           = $true
      action       = 'create-item'
      dry_run      = (-not $Commit)
      description  = $ItemDesc
      item_type    = $ItemType
      category     = $Category
      manufacturer = $Manufacturer
      company_code = $CompanyCode
      packing      = $Packing
      textbox_count = $boxes.Count
      combo_count   = $combos.Count
      note         = if (-not $Commit) { 'Dry-run only — verify Item Master control coordinates before committing.' } else { 'Commit held until Item Master field HWNDs are confirmed from live inspect.' }
    })
    exit 0
  }

  if ($Action -eq 'click-button') {
    if (-not $ButtonText) { throw '-ButtonText required' }
    foreach ($w in (Get-TopWindows $tpid)) {
      $kids = Get-ChildInfo $w
      $btn = $kids | Where-Object { ($_.cls -match 'Button') -and ($_.text -replace '&','').Trim() -eq $ButtonText } | Select-Object -First 1
      if ($btn) {
        [void][SamarthW32]::PostMessage([IntPtr]$btn.hwnd, [SamarthW32]::BM_CLICK, [IntPtr]::Zero, [IntPtr]::Zero)
        Start-Sleep -Milliseconds 800
        Emit ([pscustomobject]@{ ok = $true; clicked = $btn.text; window = [SamarthW32]::Text($w); popups = (Get-Popups $tpid) })
        exit 0
      }
    }
    throw "Button not found: $ButtonText"
  }
} catch {
  Emit ([pscustomobject]@{ ok = $false; error = $_.Exception.Message })
  exit 1
}
