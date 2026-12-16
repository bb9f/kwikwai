# scripts/smoke-test.ps1 —— 后端冒烟测试
#
# 目的：在前端界面还没写之前，先把风险最高的后端链路单独验一遍。
# 覆盖：服务启动 → 路由 → 配置读写 → 建课程 → 建课件 → 上传文件 → 原生引擎渲染
#       → 页面记录落盘 → 逐页分析（调 DeepSeek）→ 对话问答（SSE 流式）
#
# 用法（在项目目录下，另开一个窗口先跑 node server.js）：
#   powershell -ExecutionPolicy Bypass -File scripts\smoke-test.ps1 -PdfPath "C:\某本课件.pdf"
#
# 参数：
#   -PdfPath   要上传的 PDF 路径。不传则跳过上传与后续步骤（只验前几步）。
#   -BaseUrl   服务地址，默认 http://127.0.0.1:5178
#   -Keep      保留测试产生的课程，不自动删除（默认会删）

[CmdletBinding()]
param(
    [string]$BaseUrl = 'http://127.0.0.1:5178',
    [string]$PdfPath = '',
    [switch]$Keep
)

$ErrorActionPreference = 'Stop'

$script:passed = 0
$script:failed = 0
$script:courseId = $null
$script:deckId = $null

function Write-Head($text) {
    Write-Host ''
    Write-Host ('─' * 62) -ForegroundColor DarkGray
    Write-Host "  $text" -ForegroundColor Cyan
    Write-Host ('─' * 62) -ForegroundColor DarkGray
}

function Test-Step {
    param([string]$Name, [scriptblock]$Body)
    Write-Host ''
    Write-Host "▶ $Name" -ForegroundColor White
    try {
        $result = & $Body
        Write-Host "  ✅ 通过" -ForegroundColor Green
        $script:passed++
        return $result
    } catch {
        Write-Host "  ❌ 失败：$($_.Exception.Message)" -ForegroundColor Red
        if ($_.ErrorDetails -and $_.ErrorDetails.Message) {
            Write-Host "     详情：$($_.ErrorDetails.Message)" -ForegroundColor DarkRed
        }
        $script:failed++
        return $null
    }
}

# PowerShell 5.1 里直接传字符串给 -Body 会按 Latin1 编码，中文会变乱码。
# 所以统一先转成 UTF-8 字节再发。
function Post-Json {
    param([string]$Uri, $Object)
    $json = if ($null -eq $Object) { '{}' } else { $Object | ConvertTo-Json -Depth 10 -Compress }
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    Invoke-RestMethod -Method Post -Uri $Uri -Body $bytes -ContentType 'application/json; charset=utf-8'
}

function Get-Json {
    param([string]$Uri)
    Invoke-RestMethod -Method Get -Uri $Uri
}

# ════════════════════════════════════════════════════════════════════

Write-Head 'For_Lecture 后端冒烟测试'
Write-Host "  服务地址：$BaseUrl"
Write-Host "  PDF 路径：$(if ($PdfPath) { $PdfPath } else { '（未提供，将跳过导入相关步骤）' })"

# ── 1. 服务是否活着 + 引擎可用性
$health = Test-Step '1. 服务健康检查 /api/health' {
    Get-Json "$BaseUrl/api/health"
}

if ($health) {
    Write-Host "     Prompt 版本：$($health.promptVersion)"
    Write-Host "     模型：$($health.api.model)"
    Write-Host "     API Key：$(if ($health.api.hasApiKey) { '已配置' } else { '未配置' })"
    if ($health.engine.available) {
        Write-Host "     渲染引擎：可用（$($health.engine.backend) $($health.engine.engineVersion)）" -ForegroundColor Green
    } else {
        Write-Host "     渲染引擎：不可用（$($health.engine.code)）" -ForegroundColor Yellow
        Write-Host "       $($health.engine.hint)" -ForegroundColor Yellow
    }
}

# ── 2. 配置读写
$config = Test-Step '2. 读取配置 /api/config' {
    Get-Json "$BaseUrl/api/config"
}
if ($config) {
    Write-Host "     目标语言：$($config.targetLanguage)　DPI：$($config.dpi)　并发：$($config.analysisConcurrency)"
    Write-Host "     批量分析思考模式：$($config.thinkingForAnalysis)　问答思考模式：$($config.thinkingForQA)"
}

# ── 3. 建课程
$course = Test-Step '3. 新建课程 POST /api/courses' {
    Post-Json "$BaseUrl/api/courses" @{ name = '冒烟测试课程'; color = '#4f8cff' }
}
if ($course) {
    $script:courseId = $course.id
    Write-Host "     课程 id：$($course.id)　名称：$($course.name)"
}

# ── 4. 建课件
if ($script:courseId) {
    $deck = Test-Step '4. 在课程下新建课件 POST /api/courses/:id/decks' {
        Post-Json "$BaseUrl/api/courses/$($script:courseId)/decks" @{
            title        = '冒烟测试课件'
            originalName = if ($PdfPath) { Split-Path $PdfPath -Leaf } else { 'demo.pdf' }
            sourceType   = 'pdf'
            ext          = 'pdf'
        }
    }
    if ($deck) {
        $script:deckId = $deck.id
        Write-Host "     课件 id：$($deck.id)　摄取阶段：$($deck.ingest.stage)"
    }
}

# ── 5. 上传 PDF
if ($script:deckId -and $PdfPath) {
    if (-not (Test-Path -LiteralPath $PdfPath)) {
        Write-Host ''
        Write-Host "▶ 5. 上传 PDF" -ForegroundColor White
        Write-Host "  ❌ 失败：找不到文件 $PdfPath" -ForegroundColor Red
        $script:failed++
    } else {
        $sizeMB = [math]::Round((Get-Item -LiteralPath $PdfPath).Length / 1MB, 2)
        $upload = Test-Step "5. 上传 PDF（$sizeMB MB）PUT /api/decks/:id/source" {
            Invoke-RestMethod -Method Put -Uri "$BaseUrl/api/decks/$($script:deckId)/source?ext=pdf" `
                -InFile $PdfPath -ContentType 'application/octet-stream'
        }
        if ($upload) { Write-Host "     已接收 $($upload.bytes) 字节" }
    }
}

# ── 6. 轮询摄取状态（引擎渲染是耗时步骤，这里等它跑完）
if ($script:deckId -and $PdfPath) {
    Test-Step '6. 等待原生引擎渲染完成' {
        $deadline = (Get-Date).AddMinutes(10)
        $lastStage = ''
        while ((Get-Date) -lt $deadline) {
            $status = Get-Json "$BaseUrl/api/decks/$($script:deckId)/render/status"
            if ($status.stage -ne $lastStage) {
                Write-Host "     阶段：$($status.stage)　图片：$($status.imageCount)　页数：$($status.pageCount)"
                $lastStage = $status.stage
            }
            if ($status.stage -eq 'ready') {
                Write-Host "     ✅ 渲染完成，共 $($status.imageCount) 张页面图" -ForegroundColor Green
                return $status
            }
            if ($status.stage -eq 'failed') {
                throw "摄取失败：$($status.error)"
            }
            Start-Sleep -Seconds 2
        }
        throw '等待超时（10 分钟）'
    }
}

# ── 7. 页面记录
$pages = $null
if ($script:deckId) {
    $pages = Test-Step '7. 读取页面列表 GET /api/decks/:id/pages' {
        Get-Json "$BaseUrl/api/decks/$($script:deckId)/pages"
    }
    if ($pages) {
        Write-Host "     共 $($pages.pages.Count) 页"
        $first = $pages.pages | Select-Object -First 1
        if ($first) {
            Write-Host "     首页：$($first.label)　图片：$($first.image.file)　已抽文本 $($first.quality.charCount) 字"
        }
    }
}

# ── 8. 单页分析（会真的调 DeepSeek，需要 API Key）
if ($pages -and $pages.pages.Count -gt 0) {
    $firstPage = $pages.pages | Select-Object -First 1
    $analyzed = Test-Step "8. 分析第 1 页 POST /api/decks/:id/pages/:pid/analyze" {
        Post-Json "$BaseUrl/api/decks/$($script:deckId)/pages/$($firstPage.id)/analyze" @{}
    }
    if ($analyzed) {
        $a = $analyzed.analysis
        Write-Host "     状态：$($a.status)　模型：$($a.model)　用了截图：$($a.visionUsed)　尝试：$($a.attempts) 次"
        if ($a.usage) {
            Write-Host "     token：输入 $($a.usage.promptTokens)（缓存命中 $($a.usage.cacheHit)）／输出 $($a.usage.completionTokens)"
        }
        if ($a.status -eq 'done' -and $a.result) {
            Write-Host "     标题：$($a.result.title)" -ForegroundColor Green
            Write-Host "     总结：$($a.result.summary)"
            Write-Host "     要点数：$($a.result.keyPoints.Count)　术语数：$($a.result.terms.Count)　公式数：$($a.result.formulas.Count)"
        } elseif ($a.error) {
            Write-Host "     错误：$($a.error)" -ForegroundColor Red
        }
    }
}

# ── 9. 问答（SSE 流式）—— 用 Invoke-WebRequest 看原始流
if ($script:deckId -and $pages -and $pages.pages.Count -gt 0) {
    $firstPage = $pages.pages | Select-Object -First 1
    Test-Step '9. 建线程并提问（SSE 流式）' {
        $thread = Post-Json "$BaseUrl/api/decks/$($script:deckId)/threads" @{
            scope = @{ type = 'page'; pageId = $firstPage.id }
        }
        Write-Host "     线程 id：$($thread.id)"

        $body = @{ question = '这一页主要在讲什么？用一句话回答。' } | ConvertTo-Json -Compress
        $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($body)

        # 用 Invoke-WebRequest 才能看到 SSE 的原始文本流
        $resp = Invoke-WebRequest -Method Post `
            -Uri "$BaseUrl/api/decks/$($script:deckId)/threads/$($thread.id)/messages" `
            -Body $bodyBytes -ContentType 'application/json; charset=utf-8'

        $raw = $resp.Content
        $deltaCount = ([regex]::Matches($raw, 'event: delta')).Count
        $hasDone = $raw -match 'event: done'
        $hasError = $raw -match 'event: error'

        Write-Host "     SSE 事件：delta × $deltaCount，done=$hasDone，error=$hasError"
        if ($hasError) {
            $m = [regex]::Match($raw, 'event: error\s*\r?\n\s*data: (.*)')
            throw "流式返回了错误：$($m.Groups[1].Value)"
        }
        if ($deltaCount -eq 0) { throw '没有收到任何 delta 分片，SSE 流可能有问题' }
        return $true
    }
}

# ════════════════════════════════════════════════════════════════════
Write-Head '结果汇总'
Write-Host "  通过：$($script:passed) 项" -ForegroundColor Green
if ($script:failed -gt 0) {
    Write-Host "  失败：$($script:failed) 项" -ForegroundColor Red
} else {
    Write-Host '  失败：0 项' -ForegroundColor Green
}

if ($script:courseId -and -not $Keep) {
    Write-Host ''
    Write-Host '  正在清理测试数据…' -ForegroundColor DarkGray
    try {
        Invoke-RestMethod -Method Delete -Uri "$BaseUrl/api/courses/$($script:courseId)?withDecks=1" | Out-Null
        Write-Host '  已删除测试课程。' -ForegroundColor DarkGray
    } catch {
        Write-Host "  清理失败（不影响结论）：$($_.Exception.Message)" -ForegroundColor Yellow
        Write-Host "  可手动删除：data\courses\$($script:courseId).json" -ForegroundColor Yellow
    }
} elseif ($script:courseId) {
    Write-Host ''
    Write-Host "  已保留测试课程（-Keep）：$($script:courseId)" -ForegroundColor DarkGray
}

Write-Host ''
if ($script:failed -gt 0) { exit 1 } else { exit 0 }
