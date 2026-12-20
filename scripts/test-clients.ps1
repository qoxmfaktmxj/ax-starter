param([ValidateSet('Web','Devices','All')][string]$Stage='All')
$ErrorActionPreference='Stop'
function Run([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program 실행 실패 ($LASTEXITCODE)" }
}
function Verify-Stage([string]$Name) {
    $project='ax-check-'+$Name.ToLowerInvariant()+'-'+[guid]::NewGuid().ToString('N').Substring(0,10)
    $config=@('compose','-p',$project,'-f','compose.yaml','-f','compose.override.yaml','-f','deploy/compose/portal-test.yaml')
    if ($Name -eq 'Devices') {$config+=@('-f','deploy/compose/device-test.yaml')}
    if ($env:AX_BUILD_CA_FILE) {$config+=@('-f','deploy/compose/build-ca.yaml')}
    $config+=@('--profile','test')
    Write-Host "검사 프로젝트 $project"
    try {
        Run docker ($config+@('config','--quiet'))
        Run docker ($config+@('build','test-web','test','test-migrate','test-export-takeover','test-setup-e2e','test-worker','api'))
        Run docker ($config+@('up','-d','--no-build','portal','test-worker'))
        if ($Name -eq 'Web') {
            Run docker ($config+@('run','--rm','test','pnpm','test:integration'))
            Run docker ($config+@('run','--rm','test','pnpm','test:api'))
            # 로그인 레이트리밋(/sign-in/username 60초 30회, IP별)이 test:api에서 쓴 횟수를 e2e로 넘기지 않게 창 하나를 비운다.
            Start-Sleep -Seconds 61
            Run docker ($config+@('run','--rm','test','pnpm','e2e'))
            return
        }
        $port=if ($env:AX_TEST_PORT) {$env:AX_TEST_PORT} else {'3194'}
        $env:AX_TEST_ORIGIN="http://localhost:$port"
        $env:AX_PORTAL_URL=$env:AX_TEST_ORIGIN+'/'
        # 클라이언트 검사도 test 서비스와 같은 compose 값을 쓴다.
        $env:LOCAL_FIXTURE_PASSWORD=((& docker @($config+@('config','--format','json'))) | ConvertFrom-Json).services.test.environment.LOCAL_FIXTURE_PASSWORD
        $env:CARGO_TARGET_DIR=Join-Path $PSScriptRoot '../output/client-tests-target'
        Run cargo @('build','--release','--locked','--features','client-test','--manifest-path','apps/desktop/Cargo.toml')
        $env:AX_WINDOWS_EXE=Join-Path $env:CARGO_TARGET_DIR 'release/ax-workspace.exe'
        Run node @('tests/clients/windows.mjs')
        Run node @('tests/clients/pwa.mjs')
    } finally {
        $filter="label=com.docker.compose.project=$project"
        $names=@(docker ps -a --filter $filter --format '{{.Names}}')+@(docker network ls --filter $filter --format '{{.Name}}')+@(docker volume ls --filter $filter --format '{{.Name}}')
        foreach ($resource in $names) {
            if (!$resource.StartsWith($project+'_') -and !$resource.StartsWith($project+'-')) {throw "검사 전용 자원을 확인하세요. $resource"}
        }
        Run docker ($config+@('down','--volumes','--remove-orphans'))
        $tags=@(docker image ls --format '{{.Repository}}:{{.Tag}}' | Where-Object {$_.StartsWith($project+'-')})
        foreach ($tag in $tags) {
            if (!@(docker ps -a --filter "ancestor=$tag" -q).Count) {Run docker @('image','rm',$tag)}
        }
    }
}
Push-Location (Join-Path $PSScriptRoot '..')
try {
    $snapshot='output/platforms-'+[guid]::NewGuid().ToString('N').Substring(0,10)+'/portal'
    $env:AX_TEST_PORTAL_DIST='./'+$snapshot
    Run pnpm @('exec','vite','build','--config','apps/web-portal/vite.config.ts','--outDir',('../../'+$snapshot))
    if($Stage -in 'Web','All') {Verify-Stage 'Web'}
    if($Stage -in 'Devices','All') {Verify-Stage 'Devices'}
} finally { Pop-Location }
