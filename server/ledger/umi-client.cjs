'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

class UmiError extends Error {
  constructor(message, statusCode = 502, cause) {
    super(message, { cause });
    this.name = 'UmiError';
    this.statusCode = statusCode;
    this.code = 'UMI_UNAVAILABLE';
  }
}

function safeSegment(value, label) {
  const text = String(value || '');
  if (!/^[A-Za-z0-9._:-]{1,120}$/.test(text)) throw new UmiError(`${label} contains unsupported characters.`, 400);
  return text;
}

class UmiClient {
  constructor() {
    this.mode = (process.env.TRUSTMESH_UMI_MODE || 'off').toLowerCase();
    if (!['off', 'required'].includes(this.mode)) throw new Error('TRUSTMESH_UMI_MODE must be off or required.');
    this.baseUrl = (process.env.UMI_API_BASE_URL || 'https://sandbox.nfinite.in/umi5000/umi/v1/org1').replace(/\/$/, '');
    this.healthUrl = process.env.UMI_HEALTH_URL || 'https://sandbox.nfinite.in/umi5000/rtsp-sbi/api/v1/health';
    this.timeoutMs = Number(process.env.UMI_TIMEOUT_MS || 30000);
    this.partyMap = this.readPartyMap();
  }

  get enabled() { return this.mode === 'required'; }

  readPartyMap() {
    const raw = process.env.UMI_RISK_PARTY_MAP || '{}';
    try {
      const map = JSON.parse(raw);
      if (!map || Array.isArray(map) || typeof map !== 'object') throw new Error('must be a JSON object');
      return Object.fromEntries(Object.entries(map).map(([address, entityId]) => [String(address).trim(), String(entityId).trim()]));
    } catch (error) {
      throw new Error(`UMI_RISK_PARTY_MAP must be a JSON object: ${error.message}`);
    }
  }

  publicStatus() {
    return {
      provider: 'Nfinite UMI', mode: this.mode, enabled: this.enabled,
      baseUrl: this.baseUrl, mappedParties: Object.keys(this.partyMap).length,
      settlementAction: 'manual after APPROVE',
    };
  }

  async fetchJson(url, init = {}, timeoutMs = this.timeoutMs) {
    if (process.platform === 'win32') return this.fetchJsonWithWindowsProxy(url, init, timeoutMs);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { ...init, signal: controller.signal });
      const raw = await response.text();
      let data;
      try { data = raw ? JSON.parse(raw) : {}; } catch { data = { raw: raw.slice(0, 2000) }; }
      return { response, data };
    } catch (error) {
      throw new UmiError(`UMI request failed: ${error.name === 'AbortError' ? 'request timed out' : error.message}`, 502, error);
    } finally { clearTimeout(timer); }
  }

  async fetchJsonWithWindowsProxy(url, init = {}, timeoutMs = this.timeoutMs) {
    const encode = value => Buffer.from(value, 'utf8').toString('base64');
    const script = [
      "$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'",
      `$u=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encode(String(url))}'))`,
      `$m=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encode(String(init.method || 'GET'))}'))`,
      `$ho=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encode(JSON.stringify(init.headers || {}))}')) | ConvertFrom-Json; $h=@{}; $ho.PSObject.Properties | ForEach-Object {$h[$_.Name]=$_.Value}`,
      `$b=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encode(String(init.body || ''))}'))`,
      '$p=@{Uri=$u;Method=$m;Headers=$h;TimeoutSec=' + Math.max(1, Math.ceil(timeoutMs / 1000)) + ';UseBasicParsing=$true}',
      'if($b){$p.Body=$b}',
      'try{$r=Invoke-WebRequest @p;$s=[int]$r.StatusCode;$c=[string]$r.Content}',
      'catch{$r=$_.Exception.Response;if(!$r){[Console]::Error.WriteLine($_.Exception.Message);exit 1};$s=[int]$r.StatusCode;$reader=New-Object IO.StreamReader($r.GetResponseStream());$c=$reader.ReadToEnd();$reader.Close()}',
      '[Console]::Out.Write((@{status=$s;content=$c}|ConvertTo-Json -Compress -Depth 5))',
    ].join('\n');
    try {
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        timeout: timeoutMs + 5000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
      });
      const result = JSON.parse(stdout.trim());
      let data;
      try { data = result.content ? JSON.parse(result.content) : {}; } catch { data = { raw: String(result.content).slice(0, 2000) }; }
      return { response: { ok: result.status >= 200 && result.status < 300, status: result.status }, data };
    } catch (error) {
      throw new UmiError(`UMI request failed: ${error.killed ? 'request timed out' : error.stderr?.trim() || error.message}`, 502, error);
    }
  }

  async health() {
    const { response, data } = await this.fetchJson(this.healthUrl, { headers: { accept: 'application/json' } }, Math.min(5000, this.timeoutMs));
    return { reachable: response.ok && data?.success !== false, httpStatus: response.status, endpoint: this.healthUrl, data };
  }

  parseSettlement(input) {
    if (!this.enabled) throw new UmiError('UMI integration is disabled. Set TRUSTMESH_UMI_MODE=required to enable it.', 503);
    const settlementId = safeSegment(input?.settlementId, 'settlementId');
    const assetType = safeSegment(input?.assetType, 'assetType');
    const useCaseId = safeSegment(input?.useCaseId, 'UseCase-Id');
    const body = input?.request;
    const settlement = body?.payload?.interLedger?.settlement;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new UmiError('UMI request must be a JSON object.', 400);
    if (body.context?.contractName !== 'InterLedgerContract' || body.context?.action !== 'STT3' ||
        settlement?.settlementType !== 'STT3' || settlement.id !== settlementId) {
      throw new UmiError('Request must match the UMI ReqSettle STT3 contract and settlement ID.', 400);
    }
    if (body.context?.subtype && body.context.subtype !== assetType) throw new UmiError('Asset type does not match the UMI request subtype.', 400);
    if (!Array.isArray(settlement.instructions) || settlement.instructions.length === 0) throw new UmiError('UMI settlement must contain instructions.', 400);
    const payment = settlement.instructions.find(item => item.instructionType === 'SI13');
    if (!payment) throw new UmiError('UMI STT3 request has no SI13 payment instruction to screen.', 400);
    const amount = Number(payment.meta?.paymentAmount);
    if (!Number.isFinite(amount) || amount <= 0) throw new UmiError('UMI SI13 paymentAmount must be a positive numeric INR amount.', 400);
    if (!settlement.idempotencyKey) throw new UmiError('UMI settlement requires an idempotencyKey before submission.', 400);
    const from = this.partyMap[payment.sender] || this.partyMap[payment.senderCustodian];
    const to = this.partyMap[payment.receiver] || this.partyMap[payment.receiverCustodian];
    if (!from || !to) throw new UmiError('Map the SI13 sender and receiver to TrustMesh entity IDs in UMI_RISK_PARTY_MAP.', 400);
    return { settlementId, assetType, useCaseId, body, amount, from, to, paymentSender: payment.sender, paymentReceiver: payment.receiver };
  }

  async submitSettlement(intent) {
    if (!this.enabled) throw new UmiError('UMI integration is disabled.', 503);
    const settlementId = safeSegment(intent.settlementId, 'settlementId');
    const assetType = safeSegment(intent.assetType, 'assetType');
    const useCaseId = safeSegment(intent.useCaseId, 'UseCase-Id');
    const endpoint = new URL(`${this.baseUrl}/ReqSettle/${encodeURIComponent(settlementId)}`);
    endpoint.searchParams.set('action', 'STT3');
    endpoint.searchParams.set('type', assetType);
    const { response, data } = await this.fetchJson(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'UseCase-Id': useCaseId },
      body: JSON.stringify(intent.request),
    });
    if (!response.ok || data?.success === false) {
      throw new UmiError(`UMI ReqSettle rejected the request (HTTP ${response.status}).`, 502);
    }
    return {
      provider: 'Nfinite UMI', status: 'SUBMITTED', settlementId,
      requestId: intent.request?.context?.requestId || null,
      httpStatus: response.status, response: data, submittedAt: new Date().toISOString(),
    };
  }
}

module.exports = { UmiClient, UmiError };
