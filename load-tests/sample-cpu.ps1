# Samples CPU and memory every 5 s during a load test (Windows). Writes CSV.
#   powershell -NoProfile -ExecutionPolicy Bypass -File load-tests/sample-cpu.ps1 -Out cpu.csv -Seconds 300
# Columns: total CPU % of the whole machine, and CPU % / memory (MB) for node (API +
# workers + relay together), k6, and the Docker VM (vmmemWSL) that runs Postgres and Redis.
# Process CPU % is "percent of ONE core" summed over processes (800 = all 8 cores busy).
param([string]$Out = "cpu.csv", [int]$Seconds = 300)

"t_s,total_cpu_pct,node_cpu_pct,node_mem_mb,k6_cpu_pct,k6_mem_mb,docker_vm_cpu_pct,docker_vm_mem_mb" | Out-File -Encoding ascii $Out
$start = Get-Date
$names = @("node*", "k6", "vmmem*")
while (((Get-Date) - $start).TotalSeconds -lt $Seconds) {
  $t = [int]((Get-Date) - $start).TotalSeconds
  $total = [int](Get-Counter '\Processor(_Total)\% Processor Time' -SampleInterval 1 -MaxSamples 1).CounterSamples[0].CookedValue
  $cells = @($t, $total)
  foreach ($name in $names) {
    $cpu = 0
    try {
      $samples = (Get-Counter "\Process($name)\% Processor Time" -ErrorAction Stop).CounterSamples
      $cpu = [int](($samples | Measure-Object -Property CookedValue -Sum).Sum)
    } catch { $cpu = 0 }
    $mem = [int]((Get-Process -Name $name -ErrorAction SilentlyContinue | Measure-Object -Property WorkingSet64 -Sum).Sum / 1MB)
    $cells += $cpu
    $cells += $mem
  }
  ($cells -join ",") | Out-File -Append -Encoding ascii $Out
  Start-Sleep -Seconds 4
}
