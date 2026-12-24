import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { measureActivitySpeeds, type ActivitySpeed, type ActivitySpeedSnapshot } from "./activity-speed.js";
import { getOnlineActivityDeviceIds } from "./activity-presence.js";

type Role = "owner" | "super_admin" | "admin";
type Section = "overview" | "activity" | "customers" | "servers" | "team" | "manager";
type ManagerLimitKey = "customerDailyLimitBytes" | "customerWeeklyLimitBytes" | "customerMonthlyLimitBytes" | "tweaksDailyLimitBytes" | "tweaksWeeklyLimitBytes" | "tweaksMonthlyLimitBytes";
type ManagerLimits = Record<ManagerLimitKey, string | null> & { updatedAt?: string | null };
type ManagerLimitForm = Record<ManagerLimitKey, { amount: string; unit: "KB" | "MB" | "GB" | "TB" }>;
const managerLimitKeys: ManagerLimitKey[] = ["customerDailyLimitBytes", "customerWeeklyLimitBytes", "customerMonthlyLimitBytes", "tweaksDailyLimitBytes", "tweaksWeeklyLimitBytes", "tweaksMonthlyLimitBytes"];
const emptyManagerForm = (): ManagerLimitForm => Object.fromEntries(managerLimitKeys.map((key) => [key, { amount: "", unit: "GB" }])) as ManagerLimitForm;
function managerValueFromBytes(bytes: string | null): { amount: string; unit: "KB" | "MB" | "GB" | "TB" } {
  if (bytes === null) return { amount: "", unit: "GB" };
  const value = BigInt(bytes);
  const units = [["TB", 1_000_000_000_000n], ["GB", 1_000_000_000n], ["MB", 1_000_000n], ["KB", 1_000n]] as const;
  for (const [unit, factor] of units) {
    const scaled = value * 1_000_000n;
    if (scaled % factor !== 0n) continue;
    const amount = (scaled / factor).toString().padStart(7, "0");
    const whole = amount.slice(0, -6) || "0";
    const fraction = amount.slice(-6).replace(/0+$/, "");
    return { amount: fraction ? `${whole}.${fraction}` : whole, unit };
  }
  return { amount: (value / 1_000n).toString(), unit: "KB" };
}
type TlsSniPanelConfig = { name: string; address: string; port: string; host: string; sni: string; insecure: boolean; pin: string; utls: string; server: string; token: string; pinnedHere: boolean; ipv6: boolean; hostHeadersText: string };
const emptyTlsSniPanelConfig: TlsSniPanelConfig = { name: "", address: "", port: "443", host: "", sni: "", insecure: false, pin: "", utls: "Android", server: "", token: "", pinnedHere: false, ipv6: false, hostHeadersText: "" };
type Server = { id: string; name: string; protocol: "vless" | "v2ray/tcp" | "vless_proxy" | "ssh" | "tls_sni"; active: boolean; speedTier: "FAST" | "SLOW"; serverMessage: string; createdAt?: string };
type FreePlug = { id: string; name: string; servers?: Array<{ serverId: string; serverName: string; protocol: Server["protocol"]; active: boolean }>; serverId: string; serverName: string; protocol: Server["protocol"]; serverActive: boolean; speedTier: "FAST" | "SLOW"; serverMessage: string; days: number; durationSeconds?: number; dataLimitGb: string; dataLimitBytes: string; usedBytes: string; todayUsedBytes?: string; rollingSevenDaysUsedBytes?: string; weeklyUsedBytes: string; remainingBytes: string; plugExpired: boolean; usageAvailable?: boolean; active: boolean; note?: string };
type Customer = {
  id: string;
  name: string;
  deviceId?: string | null;
  deviceLinked: boolean;
  note: string;
  serverId: string;
  serverIds: string[];
  serverName: string;
  serverProtocol: Server["protocol"];
  serverActive: boolean;
  expiresAt: string;
  dataLimitBytes: string;
  downloadBytes: string;
  uploadBytes: string;
  todayDownloadBytes?: string;
  todayUploadBytes?: string;
  rollingSevenDaysDownloadBytes?: string;
  rollingSevenDaysUploadBytes?: string;
  lifetimeDownloadBytes?: string;
  lifetimeUploadBytes?: string;
  lastSeenAt: string | null;
  active: boolean;
  status: "active" | "expired" | "suspended";
};
type PanelAccount = { userId: string; username: string; role: Role; codeLogin: boolean; credentialActive: boolean; accountActive: boolean; serverIds?: string[]; createdAt?: string };
type OverviewSession = { sessionId: string; label: string; serverName: string; downloadBytes: string; uploadBytes: string; updatedAt: string; source: "customer" | "free_plug" };
type OverviewData = {
  reportingWindowSeconds: number;
  refreshedAt: string;
  activeSessionCount: number;
  customerCount: number;
  activeServerCount: number;
  bandwidth: { downloadBytes: string; uploadBytes: string; combinedBytes: string };
  usageTablesAvailable: { customer: boolean; freePlug: boolean | null };
  recentSessions: OverviewSession[];
};
type ActivityDevice = {
  deviceId: string; label: string; status: string; registeredAt: string | null; lastSeenAt: string | null;
  customerName: string; customerActive: boolean | number; customerExpiresAt: string;
  serverName: string | null; serverActive: boolean | number | null;
};
type ActivitySession = {
  sessionId: string; deviceId: string; customerName: string; serverName: string;
  downloadBytes: string; uploadBytes: string; updatedAt: string;
};
type FreePlugActivitySession = {
  sessionId: string; freePlugId: string; plugName: string; serverName: string;
  downloadBytes: string; uploadBytes: string; updatedAt: string;
};
type ActivityData = {
  devices: ActivityDevice[]; sessions: ActivitySession[]; customerUsageAvailable: boolean;
  freePlugSessions: FreePlugActivitySession[]; freePlugUsageAvailable: boolean | null;
  reportingWindowSeconds: number; refreshIntervalSeconds: number; refreshedAt: string;
};
type FreePlugActivitySummary = { freePlugId: string; plugName: string; serverName: string; sessionCount: number; updatedAt: string };
type CustomerFilter = "all" | "attention" | "active" | "expiring" | "near-limit" | "stale" | "expired" | "suspended";
type CustomerSort = "expiry" | "usage" | "recent" | "name";
type BroadcastAudience = "customers" | "free_plugs" | "all" | "all_users";
type PanelDialog = { kind: "confirm"; title: string; message: string; confirmLabel: string } | { kind: "input"; title: string; message: string; inputLabel: string; defaultValue: string; confirmLabel: string };

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "include",
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message ?? data.error ?? `Request failed (${response.status})`);
  return data as T;
}

function protocolLabel(protocol: Server["protocol"]): string {
  return protocol === "vless" ? "VLESS / V2Ray" : protocol === "v2ray/tcp" ? "V2RAY/TCP" : protocol === "vless_proxy" ? "TCP/TLS" : protocol === "tls_sni" ? "TLS/SNI Engine" : "SSH";
}
function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date);
}
function amountToBytes(value: string, unit: "KB" | "MB" | "GB" | "TB"): string {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(value.trim());
  if (!match) throw new Error("Enter a valid data amount with up to 6 decimal places.");
  const scale = 10n ** BigInt((match[2] ?? "").length);
  const scaled = BigInt(match[1]) * scale + BigInt(match[2] ?? "0");
  const factor = { KB: 1_000n, MB: 1_000_000n, GB: 1_000_000_000n, TB: 1_000_000_000_000n }[unit];
  const bytes = scaled * factor;
  if (bytes % scale !== 0n) throw new Error("This amount does not resolve to a whole byte.");
  return (bytes / scale).toString();
}

function formatLimit(bytes: string): string {
  const gigabytes = Number(bytes) / 1_000_000_000;
  return Number.isFinite(gigabytes) ? `${gigabytes.toLocaleString(undefined, { maximumFractionDigits: 2 })} GB` : "—";
}

function formatUsage(bytes: string): string {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  return `${(value / 1024 ** index).toFixed(index === 0 ? 0 : 2)} ${units[index]}`;
}

function formatActivityRate(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond < 0) return "—";
  if (bytesPerSecond === 0) return "0 B/s";
  const units = ["B/s", "KB/s", "MB/s", "GB/s", "TB/s"];
  const index = Math.min(Math.floor(Math.log(bytesPerSecond) / Math.log(1024)), units.length - 1);
  return `${(bytesPerSecond / 1024 ** index).toFixed(index === 0 ? 1 : 2)} ${units[index]}`;
}

function sumRatesWithPrefix(rates: Record<string, ActivitySpeed>, readyEntities: Set<string>, prefix: string) {
  let downloadBytesPerSecond = 0;
  let uploadBytesPerSecond = 0;
  let ready = false;
  for (const [entityId, rate] of Object.entries(rates)) {
    if (!entityId.startsWith(prefix)) continue;
    downloadBytesPerSecond += rate.downloadBytesPerSecond;
    uploadBytesPerSecond += rate.uploadBytesPerSecond;
    if (readyEntities.has(entityId)) ready = true;
  }
  return { downloadBytesPerSecond, uploadBytesPerSecond, ready };
}

function summarizeFreePlugSessions(sessions: FreePlugActivitySession[]): FreePlugActivitySummary[] {
  const groups = new Map<string, FreePlugActivitySummary>();
  for (const session of sessions) {
    const group = groups.get(session.freePlugId) ?? {
      freePlugId: session.freePlugId,
      plugName: session.plugName,
      serverName: session.serverName,
      sessionCount: 0,
      updatedAt: session.updatedAt,
    };
    group.sessionCount += 1;
    if (new Date(session.updatedAt).getTime() > new Date(group.updatedAt).getTime()) group.updatedAt = session.updatedAt;
    groups.set(session.freePlugId, group);
  }
  return [...groups.values()].sort((left, right) => left.plugName.localeCompare(right.plugName));
}

function formatLastSeen(value: string | null): { status: string; detail: string } {
  if (!value) return { status: "Never", detail: "No app check-in" };
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { status: "Unknown", detail: "Invalid timestamp" };
  const elapsedMinutes = Math.max(0, Math.floor((Date.now() - date.getTime()) / 60_000));
  const status = elapsedMinutes < 2 ? "Online recently"
    : elapsedMinutes < 60 ? `Seen ${elapsedMinutes} min ago`
      : elapsedMinutes < 1440 ? `Seen ${Math.floor(elapsedMinutes / 60)} hr ago`
        : `Seen ${Math.floor(elapsedMinutes / 1440)} days ago`;
  return { status, detail: new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date) };
}

function usageBytes(customer: Customer): number {
  return Math.max(0, Number(customer.lifetimeDownloadBytes ?? customer.downloadBytes) || 0) +
    Math.max(0, Number(customer.lifetimeUploadBytes ?? customer.uploadBytes) || 0);
}
function localWeekStartIso(now = new Date()): string {
  const monday = new Date(now);
  monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  return monday.toISOString();
}
function nextLocalWeekStart(now = new Date()): Date {
  const next = new Date(now);
  next.setHours(0, 0, 0, 0);
  const daysUntilMonday = (8 - next.getDay()) % 7 || 7;
  next.setDate(next.getDate() + daysUntilMonday);
  return next;
}
function usagePercent(customer: Customer): number {
  const limit = Number(customer.dataLimitBytes);
  return limit > 0 ? usageBytes(customer) / limit * 100 : 0;
}
function daysUntilExpiry(customer: Customer): number {
  const expiry = new Date(customer.expiresAt).getTime();
  return Number.isFinite(expiry) ? Math.ceil((expiry - Date.now()) / 86_400_000) : Number.POSITIVE_INFINITY;
}
function noRecentCheckIn(customer: Customer): boolean {
  return !customer.lastSeenAt || Date.now() - new Date(customer.lastSeenAt).getTime() > 7 * 86_400_000;
}
function reportAgeLabel(value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "age unknown";
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1_000));
  return seconds < 60 ? `${seconds}s ago` : `${Math.floor(seconds / 60)}m ago`;
}
function reportWindowLabel(seconds: number): string {
  return seconds < 60 ? `${seconds} seconds` : `${Math.round(seconds / 60)} minutes`;
}

export default function Management({ role, section, onNavigate }: { role: Role; section: Section; onNavigate: (section: Section) => void }) {
  const isOwner = role === "owner";
  const isSuperAdmin = role === "super_admin";
  const canManageResources = isOwner || isSuperAdmin;
  const [servers, setServers] = useState<Server[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [deviceBans, setDeviceBans] = useState<Array<{ deviceId: string; reason: string; bannedAt: string }>>([]);
  const [banDeviceId, setBanDeviceId] = useState("");
  const [freePlugs, setFreePlugs] = useState<FreePlug[]>([]);
  const [plugName, setPlugName] = useState("");
  const [plugServerId, setPlugServerId] = useState("");
  const [plugServerIds, setPlugServerIds] = useState<string[]>([]);
  const [plugDays, setPlugDays] = useState("30");
  const [plugHours, setPlugHours] = useState("0");
  const [plugMinutes, setPlugMinutes] = useState("0");
  const [plugSeconds, setPlugSeconds] = useState("0");
  const [plugDataGb, setPlugDataGb] = useState("10");
  const [plugDataUnit, setPlugDataUnit] = useState<"KB" | "MB" | "GB" | "TB">("GB");
  const [customerDataUnit, setCustomerDataUnit] = useState<"KB" | "MB" | "GB" | "TB">("GB");
  const [editCustomerDataUnit, setEditCustomerDataUnit] = useState<"KB" | "MB" | "GB" | "TB">("GB");
  const [editPlugDataUnit, setEditPlugDataUnit] = useState<"KB" | "MB" | "GB" | "TB">("GB");
  const [plugNote, setPlugNote] = useState("");
  const [plugSpeedTier, setPlugSpeedTier] = useState<"FAST" | "SLOW">("FAST");
  const [editingFreePlug, setEditingFreePlug] = useState<FreePlug | null>(null);
  const [editPlugName, setEditPlugName] = useState("");
  const [editPlugServerId, setEditPlugServerId] = useState("");
  const [editPlugServerIds, setEditPlugServerIds] = useState<string[]>([]);
  const [allowanceTarget, setAllowanceTarget] = useState<{ kind: "customer"; item: Customer } | { kind: "tweak"; item: FreePlug } | null>(null);
  const [adjustDays, setAdjustDays] = useState("0");
  const [adjustDirection, setAdjustDirection] = useState<"add" | "reduce">("add");
  const [adjustDataAmount, setAdjustDataAmount] = useState("0");
  const [adjustDataUnit, setAdjustDataUnit] = useState<"KB" | "MB" | "GB" | "TB">("GB");
  const [editPlugDays, setEditPlugDays] = useState("30");
  const [editPlugHours, setEditPlugHours] = useState("0");
  const [editPlugMinutes, setEditPlugMinutes] = useState("0");
  const [editPlugSeconds, setEditPlugSeconds] = useState("0");
  const [editPlugDataGb, setEditPlugDataGb] = useState("10");
  const [editPlugNote, setEditPlugNote] = useState("");
  const [editPlugSpeedTier, setEditPlugSpeedTier] = useState<"FAST" | "SLOW">("FAST");
  const [accounts, setAccounts] = useState<PanelAccount[]>([]);
  const [selectedAdmin, setSelectedAdmin] = useState<PanelAccount | null>(null);
  const [serverAccessAdmin, setServerAccessAdmin] = useState<PanelAccount | null>(null);
  const [adminServerSelection, setAdminServerSelection] = useState<string[]>([]);
  const ownerUserId = (isOwner || isSuperAdmin) ? selectedAdmin?.userId : undefined;
  const scopedCustomerPath = (path: string) => ownerUserId ? `${path}${path.includes("?") ? "&" : "?"}ownerUserId=${encodeURIComponent(ownerUserId)}` : path;
  const [customerSearch, setCustomerSearch] = useState("");
  const [customerFilter, setCustomerFilter] = useState<CustomerFilter>("all");
  const [customerSort, setCustomerSort] = useState<CustomerSort>("expiry");
  const [editingServer, setEditingServer] = useState<Server | null>(null);
  const [messageServer, setMessageServer] = useState<Server | null>(null);
  const [serverMessageDraft, setServerMessageDraft] = useState("");
  const [serverConfigText, setServerConfigText] = useState("");
  const [loading, setLoading] = useState(true);
  const [overviewData, setOverviewData] = useState<OverviewData | null>(null);
  const [overviewError, setOverviewError] = useState("");
  const [overviewRefreshing, setOverviewRefreshing] = useState(false);
  const [activityData, setActivityData] = useState<ActivityData | null>(null);
  const [activityError, setActivityError] = useState("");
  const [activityRates, setActivityRates] = useState<Record<string, ActivitySpeed>>({});
  const [activityReadyEntities, setActivityReadyEntities] = useState<Set<string>>(new Set());
  const activitySpeedSnapshots = useRef<Map<string, ActivitySpeedSnapshot>>(new Map());
  const activityRequestInFlight = useRef(false);
  const freePlugRefreshInFlight = useRef(false);
  const [panelDialog, setPanelDialog] = useState<PanelDialog | null>(null);
  const [panelDialogValue, setPanelDialogValue] = useState("");
  const panelDialogResolver = useRef<((value: string | null) => void) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [customerDeviceId, setCustomerDeviceId] = useState("");
  const [customerNote, setCustomerNote] = useState("");
  const [serverId, setServerId] = useState("");
  const [customerServerIds, setCustomerServerIds] = useState<string[]>([]);
  const [customerDurationDays, setCustomerDurationDays] = useState("30");
  const [customerDurationHours, setCustomerDurationHours] = useState("0");
  const [customerDurationMinutes, setCustomerDurationMinutes] = useState("0");
  const [customerDurationSeconds, setCustomerDurationSeconds] = useState("0");
  const [dataLimitGb, setDataLimitGb] = useState("10");
  const [editingCustomer, setEditingCustomer] = useState<Customer | null>(null);
  const [messageCustomer, setMessageCustomer] = useState<Customer | null>(null);
  const [customerMessage, setCustomerMessage] = useState("");
  const [broadcastDialogOpen, setBroadcastDialogOpen] = useState(false);
  const [broadcastMessage, setBroadcastMessage] = useState("");
  const [broadcastAudience, setBroadcastAudience] = useState<BroadcastAudience>("customers");
  const [editName, setEditName] = useState("");
  const [editDeviceId, setEditDeviceId] = useState("");
  const [editNote, setEditNote] = useState("");
  const [editServerId, setEditServerId] = useState("");
  const [editServerIds, setEditServerIds] = useState<string[]>([]);
  const [editExpiresAt, setEditExpiresAt] = useState("");
  const [editDataLimitGb, setEditDataLimitGb] = useState("");
  const [serverName, setServerName] = useState("");
  const [protocol, setProtocol] = useState<Server["protocol"]>("vless");
  const [v2rayJson, setV2rayJson] = useState("{\n  \"outbounds\": []\n}");
  const [tlsSniConfig, setTlsSniConfig] = useState<TlsSniPanelConfig>(emptyTlsSniPanelConfig);
  const [proxyTarget, setProxyTarget] = useState("");
  const [proxyUuid, setProxyUuid] = useState("");
  const [proxyServerName, setProxyServerName] = useState("");
  const [proxyAddress, setProxyAddress] = useState("102.132.104.41:8080");
  const [proxyPayload, setProxyPayload] = useState("CONNECT [host_port] HTTP/1.1[crlf]Host: m.ring.md:443[crlf]User-Agent: FBAV/0.0.0[crlf]X-IORG-BSID: @mrdiehard[crlf][crlf]");
  const [sshHost, setSshHost] = useState("");
  const [sshPort, setSshPort] = useState("22");
  const [sshSniHostname, setSshSniHostname] = useState("");
  const [sshUsername, setSshUsername] = useState("");
  const [sshPassword, setSshPassword] = useState("");
  const [sshPrivateKey, setSshPrivateKey] = useState("");
  const [adminName, setAdminName] = useState("");
  const [superAdminName, setSuperAdminName] = useState("");
  const [superAdminUsername, setSuperAdminUsername] = useState("");
  const [superAdminPassword, setSuperAdminPassword] = useState("");
  const [generatedAccessCode, setGeneratedAccessCode] = useState("");
  const [generatedAccessName, setGeneratedAccessName] = useState("");
  const [managerForm, setManagerForm] = useState<ManagerLimitForm>(emptyManagerForm);
  const [managerUpdatedAt, setManagerUpdatedAt] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError("");
    if (section === "manager") {
      if (!isOwner) return;
      const result = await api<ManagerLimits>("/api/admin/manager-limits");
      const next = emptyManagerForm();
      for (const key of managerLimitKeys) next[key] = managerValueFromBytes(result[key]);
      setManagerForm(next); setManagerUpdatedAt(result.updatedAt ?? null);
      return;
    }
    if (section === "activity") {
      if (activityRequestInFlight.current) return;
      activityRequestInFlight.current = true;
      try {
        const result = await api<ActivityData>(scopedCustomerPath("/api/admin/activity"));
        setActivityData(result);
        setActivityError("");
        const samples = [
          ...result.sessions.map((session) => ({
            sessionId: `customer:${session.sessionId}`,
            entityId: `device:${session.deviceId}`,
            downloadBytes: session.downloadBytes,
            uploadBytes: session.uploadBytes,
            updatedAt: session.updatedAt,
          })),
          ...result.freePlugSessions.map((session) => ({
            sessionId: `free-plug:${session.sessionId}`,
            entityId: `plug:${session.freePlugId}`,
            downloadBytes: session.downloadBytes,
            uploadBytes: session.uploadBytes,
            updatedAt: session.updatedAt,
          })),
        ];
        const measured = measureActivitySpeeds(samples, activitySpeedSnapshots.current, Date.now());
        activitySpeedSnapshots.current = measured.snapshots;
        setActivityRates(measured.rates);
        setActivityReadyEntities(measured.readyEntities);
      } catch (cause) {
        setActivityError(cause instanceof Error ? cause.message : "Activity refresh failed; showing the last successful snapshot.");
        throw cause;
      } finally {
        activityRequestInFlight.current = false;
      }
      return;
    }
    if (section === "overview" || section === "customers" || section === "servers") {
      const weekStart = encodeURIComponent(localWeekStartIso());
      const [serverResult, customerResult] = await Promise.all([
        api<{ servers: Server[] }>("/api/admin/servers"),
        api<{ customers: Customer[] }>(scopedCustomerPath(`/api/admin/customers?weekStart=${weekStart}&q=${encodeURIComponent(customerSearch.trim())}`)),
      ]);
      setServers(serverResult.servers);
      setCustomers(customerResult.customers);
      const plugResult = await api<{ freePlugs: FreePlug[] }>(`/api/admin/free-plugs?weekStart=${weekStart}`);
      setFreePlugs(plugResult.freePlugs);
      if (isOwner) { const banResult = await api<{ bans: typeof deviceBans }>("/api/admin/device-bans"); setDeviceBans(banResult.bans); }
    } else if (isOwner || isSuperAdmin) {
      const [result, serverResult] = await Promise.all([api<{ accounts: PanelAccount[] }>("/api/admin/team"), api<{ servers: Server[] }>("/api/admin/servers")]);
      setAccounts(result.accounts); setServers(serverResult.servers);
    }
  }, [customerSearch, isOwner, isSuperAdmin, ownerUserId, section]);

  async function saveManagerLimits(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError(""); setSuccess("");
    try {
      const payload = Object.fromEntries(managerLimitKeys.map((key) => [key, managerForm[key].amount.trim() === "" ? null : amountToBytes(managerForm[key].amount, managerForm[key].unit)])) as Record<ManagerLimitKey, string | null>;
      const result = await api<ManagerLimits>("/api/admin/manager-limits", { method: "PUT", body: JSON.stringify(payload) });
      const next = emptyManagerForm();
      for (const key of managerLimitKeys) next[key] = managerValueFromBytes(result[key]);
      setManagerForm(next); setManagerUpdatedAt(result.updatedAt ?? null);
      setSuccess("MANAGER limits saved. Customer totals aggregate across assigned servers; server-specific caps remain active too. TWEAKS limits apply to shared plug usage.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save Manager limits."); }
    finally { setBusy(false); }
  }

  const refreshOverview = useCallback(async () => {
    try {
      const result = await api<OverviewData>(scopedCustomerPath("/api/admin/overview"));
      setOverviewData(result);
      setOverviewError("");
    } catch (cause) {
      setOverviewError(cause instanceof Error ? cause.message : "Could not refresh usage reports.");
    }
  }, []);

  const refreshOverviewAll = useCallback(async () => {
    setOverviewRefreshing(true);
    setError("");
    try {
      await Promise.all([load(), refreshOverview()]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not refresh overview data.");
    } finally {
      setOverviewRefreshing(false);
    }
  }, [load, refreshOverview]);

  function openPanelConfirm(title: string, message: string, confirmLabel = "Confirm"): Promise<boolean> {
    return new Promise((resolve) => {
      panelDialogResolver.current = (value) => resolve(value !== null);
      setPanelDialogValue("");
      setPanelDialog({ kind: "confirm", title, message, confirmLabel });
    });
  }

  function openPanelInput(title: string, message: string, inputLabel: string, defaultValue: string, confirmLabel = "Continue"): Promise<string | null> {
    return new Promise((resolve) => {
      panelDialogResolver.current = resolve;
      setPanelDialogValue(defaultValue);
      setPanelDialog({ kind: "input", title, message, inputLabel, defaultValue, confirmLabel });
    });
  }

  function resolvePanelDialog(value: string | null) {
    panelDialogResolver.current?.(value);
    panelDialogResolver.current = null;
    setPanelDialog(null);
  }

  useEffect(() => {
    let active = true;
    setLoading(true);
    void load().catch((cause: Error) => { if (active) setError(cause.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [load]);

  useEffect(() => {
    if (section !== "overview") return;
    void refreshOverview();
    const timer = window.setInterval(() => void refreshOverview(), 10_000);
    return () => window.clearInterval(timer);
  }, [section, refreshOverview]);

  useEffect(() => {
    if (section !== "activity") return;
    let active = true;
    let timer = 0;
    const poll = async () => {
      try {
        await load();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not refresh Activity data.");
      }
      if (active) timer = window.setTimeout(() => void poll(), 3_000);
    };
    timer = window.setTimeout(() => void poll(), 3_000);
    return () => { active = false; window.clearTimeout(timer); };
  }, [section, load]);

  useEffect(() => {
    if (section !== "servers") return;
    const timer = window.setInterval(() => {
      void load().catch((cause: Error) => setError(cause.message));
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [section, load]);

  useEffect(() => {
    if (section !== "servers" || !canManageResources) return;
    let active = true;
    let timer = 0;
    const poll = async () => {
      if (!freePlugRefreshInFlight.current) {
        freePlugRefreshInFlight.current = true;
        try {
          const result = await api<{ freePlugs: FreePlug[] }>("/api/admin/free-plugs");
          if (active) setFreePlugs(result.freePlugs);
        } catch (cause) {
          if (active) setError(cause instanceof Error ? cause.message : "Could not refresh shared TWEAKS usage.");
        } finally {
          freePlugRefreshInFlight.current = false;
        }
      }
      if (active) timer = window.setTimeout(() => void poll(), 3_000);
    };
    timer = window.setTimeout(() => void poll(), 3_000);
    return () => { active = false; window.clearTimeout(timer); };
  }, [section, canManageResources]);

  useEffect(() => {
    if (section !== "customers") return;
    const timer = window.setInterval(() => {
      void load().catch((cause: Error) => setError(cause.message));
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [section, load]);

  useEffect(() => {
    let active = true;
    let timer = 0;
    const scheduleNextWeekRefresh = () => {
      const delay = Math.max(1_000, nextLocalWeekStart().getTime() - Date.now() + 100);
      timer = window.setTimeout(() => {
        if (!active) return;
        void load().finally(scheduleNextWeekRefresh);
      }, delay);
    };
    scheduleNextWeekRefresh();
    return () => { active = false; window.clearTimeout(timer); };
  }, [load]);

  const availableServers = useMemo(() => servers.filter((server) => server.active), [servers]);
  const onlineActivityDevices = useMemo(
    () => getOnlineActivityDeviceIds(activityData?.devices ?? [], activityData?.sessions ?? []),
    [activityData],
  );
  const freePlugActivitySummaries = useMemo(
    () => summarizeFreePlugSessions(activityData?.freePlugSessions ?? []),
    [activityData],
  );
  const freePlugServers = useMemo(() => availableServers.filter((server) => server.protocol === "vless" || server.protocol === "vless_proxy"), [availableServers]);
  const editableFreePlugServers = useMemo(
    () => { const linked = new Set(editingFreePlug?.servers?.map((server) => server.serverId) ?? [editingFreePlug?.serverId].filter((id): id is string => Boolean(id))); return servers.filter((server) => server.active || linked.has(server.id)); },
    [servers, editingFreePlug],
  );

  function toggleCreateServer(id: string, checked: boolean) {
    const next = checked ? [...new Set([...customerServerIds, id])] : customerServerIds.filter((serverId) => serverId !== id);
    setCustomerServerIds(next);
    if (!next.includes(serverId)) setServerId(next[0] ?? "");
  }

  function toggleEditServer(id: string, checked: boolean) {
    const next = checked ? [...new Set([...editServerIds, id])] : editServerIds.filter((serverId) => serverId !== id);
    setEditServerIds(next);
    if (!next.includes(editServerId)) setEditServerId(next[0] ?? "");
  }

  async function createCustomer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError(""); setSuccess("");
    try {
      const durationFields = [customerDurationDays, customerDurationHours, customerDurationMinutes, customerDurationSeconds].map(Number);
      if (durationFields.some((value) => !Number.isInteger(value) || value < 0)) throw new Error("Duration components must be whole numbers that are zero or greater.");
      const durationSeconds = Number(customerDurationDays) * 86400 + Number(customerDurationHours) * 3600 + Number(customerDurationMinutes) * 60 + Number(customerDurationSeconds);
      if (!Number.isSafeInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > 3153600000) throw new Error("Duration must be between 1 second and 36,500 days.");
      await api("/api/admin/customers", {
        method: "POST",
        body: JSON.stringify({ name: customerName, deviceId: customerDeviceId.trim(), note: customerNote, serverId, serverIds: customerServerIds, durationSeconds, dataLimitBytes: amountToBytes(dataLimitGb, customerDataUnit), ...(ownerUserId ? { ownerUserId } : {}) }),
      });
      setCustomerName(""); setCustomerDeviceId(""); setCustomerNote("");
      setCustomerServerIds([]); setServerId("");
      setSuccess("Customer created and linked to the Device ID. Nexus Lite will check for the assignment and try to connect when it appears.");
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create customer.");
    } finally { setBusy(false); }
  }

  async function deleteCustomer(customer: Customer) {
    if (!await openPanelConfirm("Delete customer", `Delete ${customer.name}'s customer assignment? This removes access for its linked Nexus Lite Device ID.`, "Delete customer")) return;
    setBusy(true); setError(""); setSuccess("");
    try {
      await api(scopedCustomerPath(`/api/admin/customers/${customer.id}`), { method: "DELETE" });
      setSuccess(`Customer assignment deleted for ${customer.name}.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete customer assignment.");
    } finally { setBusy(false); }
  }

  async function setCustomerActive(customer: Customer, active: boolean) {
    const action = active ? "Unlock" : "Lock";
    if (!await openPanelConfirm(`${action} customer`, `${action} ${customer.name}'s account? ${active ? "This restores access only if the account is not expired or over its data limit." : "Their linked Device ID will no longer authorize VPN access."}`, `${action} account`)) return;
    setBusy(true); setError(""); setSuccess("");
    try {
      await api(scopedCustomerPath(`/api/admin/customers/${customer.id}/status`), {
        method: "POST",
        body: JSON.stringify({ active }),
      });
      setSuccess(`${customer.name}'s account ${active ? "unlocked" : "locked"}.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `Could not ${action.toLowerCase()} customer account.`);
    } finally { setBusy(false); }
  }

  function beginCustomerEdit(customer: Customer) {
    setEditingCustomer(customer);
    setEditName(customer.name);
    setEditDeviceId("");
    setEditNote(customer.note ?? "");
    const activeAssignments = (customer.serverIds?.length ? customer.serverIds : [customer.serverId])
      .filter((id) => availableServers.some((server) => server.id === id));
    setEditServerIds(activeAssignments);
    setEditServerId(activeAssignments.includes(customer.serverId) ? customer.serverId : activeAssignments[0] ?? "");
    setEditExpiresAt(customer.expiresAt.slice(0, 10));
    setEditDataLimitGb((Number(customer.dataLimitBytes) / 1_000_000_000).toString()); setEditCustomerDataUnit("GB");
    setError(""); setSuccess("");
  }

  async function updateCustomer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingCustomer) return;
    setBusy(true); setError(""); setSuccess("");
    try {
      await api(`/api/admin/customers/${editingCustomer.id}`, {
        method: "PUT",
        body: JSON.stringify({ name: editName, deviceId: editDeviceId.trim() || undefined, note: editNote, serverId: editServerId, serverIds: editServerIds, expiresAt: editExpiresAt, dataLimitBytes: amountToBytes(editDataLimitGb, editCustomerDataUnit), ...(ownerUserId ? { ownerUserId } : {}) }),
      });
      setSuccess(`Customer ${editName} updated. Nexus Lite will refresh the assignment automatically.`);
      setEditingCustomer(null);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update customer.");
    } finally { setBusy(false); }
  }

  async function extendCustomer(customer: Customer) {
    const rawDays = await openPanelInput(`Extend ${customer.name}'s access`, "Choose how many days to add to the current expiry date. Enter a whole number from 1 to 3650.", "Days to add", "30", "Add days");
    if (rawDays === null) return;
    const days = Number(rawDays);
    if (!Number.isInteger(days) || days < 1 || days > 3650) { setError("Enter a whole number of days from 1 to 3650."); return; }
    setBusy(true); setError(""); setSuccess("");
    try {
      const result = await api<{ expiresAt: string; daysAdded: number }>(scopedCustomerPath(`/api/admin/customers/${customer.id}/extend`), {
        method: "POST", body: JSON.stringify({ days }),
      });
      setSuccess(`${customer.name}'s access was extended by ${result.daysAdded} days, through ${formatDate(result.expiresAt)}.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not extend customer expiry.");
    } finally { setBusy(false); }
  }

  function beginAllowanceAdjustment(target: { kind: "customer"; item: Customer } | { kind: "tweak"; item: FreePlug }) {
    setAllowanceTarget(target); setAdjustDays("0"); setAdjustDirection("add"); setAdjustDataAmount("0"); setAdjustDataUnit("GB"); setError(""); setSuccess("");
  }

  async function applyAllowanceAdjustment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!allowanceTarget) return;
    const amount = Number(adjustDataAmount), days = Number(adjustDays);
    if (!Number.isFinite(amount) || amount < 0 || !Number.isInteger(days) || Math.abs(days) > 36500 || (days === 0 && amount === 0)) { setError("Enter a positive data amount or a whole-number day adjustment."); return; }
    const multipliers = { KB: 1_000n, MB: 1_000_000n, GB: 1_000_000_000n, TB: 1_000_000_000_000n };
    const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(adjustDataAmount.trim());
    if (!match) { setError("Enter a data amount with up to 6 decimal places."); return; }
    const fraction = match[2] ?? "", scale = 10n ** BigInt(fraction.length);
    const scaled = BigInt(match[1]) * scale + BigInt(fraction || "0");
    const product = scaled * multipliers[adjustDataUnit];
    if (product % scale !== 0n) { setError("That amount does not resolve to a whole byte."); return; }
    let dataDelta = product / scale; if (adjustDirection === "reduce") dataDelta = -dataDelta;
    const target = allowanceTarget, path = target.kind === "customer" ? scopedCustomerPath(`/api/admin/customers/${target.item.id}/adjust`) : `/api/admin/free-plugs/${target.item.id}/adjust`;
    setBusy(true); setError(""); setSuccess("");
    try {
      const result = await api<{ expiresAt?: string; days?: number; dataLimitBytes: string }>(path, { method: "POST", body: JSON.stringify({ daysDelta: days, dataDeltaBytes: dataDelta.toString() }) });
      setAllowanceTarget(null); setSuccess(`${target.item.name}: allowance updated${result.expiresAt ? ` through ${formatDate(result.expiresAt)}` : ` to ${result.days} days`}.`); await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not adjust allowance."); }
    finally { setBusy(false); }
  }

  async function sendCustomerMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!messageCustomer) return;
    const recipient = messageCustomer;
    setBusy(true); setError(""); setSuccess("");
    try {
      await api(scopedCustomerPath(`/api/admin/customers/${recipient.id}/messages`), {
        method: "POST",
        body: JSON.stringify({ message: customerMessage }),
      });
      setCustomerMessage("");
      setMessageCustomer(null);
      setSuccess(`Message sent to ${recipient.name}. It will appear in the Nexus Lite inbox when the app next checks for updates.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not send the customer message.");
    } finally { setBusy(false); }
  }

  async function setServerSpeedTier(server: Server, speedTier: "FAST" | "SLOW") {
    setBusy(true); setError(""); setSuccess("");
    try {
      await api(`/api/admin/servers/${server.id}/display`, { method: "PUT", body: JSON.stringify({ speedTier }) });
      setSuccess(`${server.name} is now labeled ${speedTier}. This label does not change or guarantee the server's actual bandwidth.`);
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not update server display label."); }
    finally { setBusy(false); }
  }

  function beginServerMessage(server: Server) {
    setMessageServer(server);
    setServerMessageDraft(server.serverMessage ?? "");
    setError(""); setSuccess("");
  }

  async function saveServerMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!messageServer) return;
    const server = messageServer;
    setBusy(true); setError(""); setSuccess("");
    try {
      await api(`/api/admin/servers/${server.id}/display`, { method: "PUT", body: JSON.stringify({ serverMessage: serverMessageDraft.trim() }) });
      setMessageServer(null);
      setSuccess(serverMessageDraft.trim() ? `Message saved for ${server.name}. It appears with that server in Nexus Lite after the next app refresh.` : `Message cleared from ${server.name}.`);
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save the server message."); }
    finally { setBusy(false); }
  }

  async function sendBroadcastMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const message = broadcastMessage.trim();
    if (!message) return;
    const audienceDescription = broadcastAudience === "all_users"
      ? "all active customer accounts across every workspace and apps using active shared TWEAKS"
      : broadcastAudience === "customers"
      ? (selectedAdmin ? `all currently active customer accounts created by ${selectedAdmin.username}` : "all currently active customer accounts in this workspace")
      : broadcastAudience === "free_plugs"
        ? "apps using active shared TWEAKS"
        : "all currently active customer accounts in this workspace and apps using active shared TWEAKS";
    if (!await openPanelConfirm("Confirm broadcast", `Send this message to ${audienceDescription}?\n\n${message}`, "Send broadcast")) return;
    setBusy(true); setError(""); setSuccess("");
    try {
      const result = await api<{ recipientCount?: number; customerRecipientCount?: number; activePublicPlugCount?: number }>("/api/admin/messages/broadcast", {
        method: "POST",
        body: JSON.stringify({ message, audience: broadcastAudience, ...(ownerUserId && broadcastAudience !== "all_users" ? { ownerUserId } : {}) }),
      });
      setBroadcastMessage("");
      setBroadcastDialogOpen(false);
      setSuccess(broadcastAudience === "all_users"
        ? `Broadcast sent to ${result.customerRecipientCount ?? 0} active customer account${result.customerRecipientCount === 1 ? "" : "s"} across all workspaces and to apps using active shared TWEAKS. It will appear in Messages with a notification on the next successful app check. TWEAKS recipient counts are a plug-count proxy.`
        : broadcastAudience === "customers"
        ? `Broadcast sent to ${result.recipientCount} active customer account${result.recipientCount === 1 ? "" : "s"}. It will appear in each app inbox when the app next checks for messages.`
        : broadcastAudience === "free_plugs"
          ? "Broadcast sent to apps using active shared TWEAKS. Anonymous TWEAKS user counts may not be known; messages appear when the app next checks for updates."
          : "Broadcast sent to active customer accounts and apps using active shared TWEAKS. Anonymous TWEAKS user counts may not be known; messages appear when each app next checks for updates.");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not send the broadcast message.";
      const noEligibleAudienceErrors: Record<string, string> = {
        no_active_customers_to_message: "There are no active customer accounts eligible to receive a broadcast right now.",
        no_active_free_plugs_to_message: "There are no active shared TWEAKS eligible to receive a broadcast right now.",
        no_eligible_audience_to_message: "There are no eligible recipients in the selected audience right now.",
        no_eligible_recipients_to_message: "There are no eligible recipients in the selected audience right now.",
      };
      setError(noEligibleAudienceErrors[message] ?? message);
    } finally { setBusy(false); }
  }

  async function createFreePlug(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError(""); setSuccess("");
    try { const durationFields = [plugDays, plugHours, plugMinutes, plugSeconds].map(Number); if (durationFields.some((value) => !Number.isInteger(value) || value < 0)) throw new Error("Duration components must be whole numbers that are zero or greater."); const durationSeconds = durationFields[0] * 86400 + durationFields[1] * 3600 + durationFields[2] * 60 + durationFields[3]; if (!Number.isSafeInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > 3153600000) throw new Error("Duration must be between 1 second and 36,500 days."); await api("/api/admin/free-plugs", { method: "POST", body: JSON.stringify({ name: plugName, serverId: plugServerIds[0], serverIds: plugServerIds, durationSeconds, dataLimitBytes: amountToBytes(plugDataGb, plugDataUnit), note: plugNote, speedTier: plugSpeedTier }) }); setPlugName(""); setPlugDays("30"); setPlugHours("0"); setPlugMinutes("0"); setPlugSeconds("0"); setPlugNote(""); setPlugServerIds([]); setPlugServerId(""); setPlugSpeedTier("FAST"); setSuccess("TWEAKS saved. It will appear in Nexus Lite for everyone after their next refresh, including installs without a Device ID assignment."); await load(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not create TWEAKS."); } finally { setBusy(false); }
  }

  async function deleteFreePlug(plug: FreePlug) {
    if (!await openPanelConfirm("Revoke TWEAKS", `Permanently delete “${plug.name}”? This is different from temporarily locking it. Active installs will no longer receive this plug after refresh.`, "Revoke and delete")) return; setBusy(true); setError(""); setSuccess("");
    try { await api(`/api/admin/free-plugs/${plug.id}`, { method: "DELETE" }); setSuccess(`${plug.name} revoked and deleted.`); await load(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not delete TWEAKS."); } finally { setBusy(false); }
  }

  function beginFreePlugEdit(plug: FreePlug) {
    setEditingFreePlug(plug); setEditPlugName(plug.name); setEditPlugServerId(plug.serverId); setEditPlugServerIds((plug.servers?.map((server) => server.serverId) ?? [plug.serverId]));
    const totalSeconds = Math.max(1, plug.durationSeconds ?? plug.days * 86400);
    setEditPlugDays(String(Math.floor(totalSeconds / 86400))); setEditPlugHours(String(Math.floor(totalSeconds % 86400 / 3600))); setEditPlugMinutes(String(Math.floor(totalSeconds % 3600 / 60))); setEditPlugSeconds(String(totalSeconds % 60));
    setEditPlugDataGb(String(plug.dataLimitGb)); setEditPlugDataUnit("GB"); setEditPlugNote(plug.note ?? "");
    setEditPlugSpeedTier(plug.speedTier ?? "FAST");
    setError(""); setSuccess("");
  }

  async function updateFreePlug(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingFreePlug) return;
    setBusy(true); setError(""); setSuccess("");
    try {
      const components = [editPlugDays, editPlugHours, editPlugMinutes, editPlugSeconds].map(Number);
      if (components.some((value) => !Number.isInteger(value) || value < 0) || components[1] > 23 || components[2] > 59 || components[3] > 59) throw new Error("Duration components must be whole numbers; hours 0–23 and minutes/seconds 0–59.");
      const durationSeconds = components[0] * 86400 + components[1] * 3600 + components[2] * 60 + components[3];
      if (!Number.isSafeInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > 3153600000) throw new Error("Duration must be between 1 second and 36,500 days.");
      await api(`/api/admin/free-plugs/${editingFreePlug.id}`, { method: "PUT", body: JSON.stringify({ name: editPlugName, serverId: editPlugServerIds[0] ?? editPlugServerId, serverIds: editPlugServerIds, durationSeconds, dataLimitBytes: amountToBytes(editPlugDataGb, editPlugDataUnit), active: Boolean(editingFreePlug.active), note: editPlugNote, speedTier: editPlugSpeedTier }) });
      const savedName = editPlugName;
      setEditingFreePlug(null);
      try {
        await load();
        setSuccess(`TWEAKS ${savedName} saved. The panel list is refreshed and installs will receive the update on their next automatic check.`);
      } catch (cause) {
        setSuccess(`TWEAKS ${savedName} was saved, but the panel list could not refresh. Use Refresh to reload it.`);
        setError(cause instanceof Error ? cause.message : "The TWEAKS was saved, but the panel list could not refresh.");
      }
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not update TWEAKS."); }
    finally { setBusy(false); }
  }

  async function setFreePlugActive(plug: FreePlug, active: boolean) {
    setBusy(true); setError(""); setSuccess("");
    try {
      await api(`/api/admin/free-plugs/${plug.id}`, { method: "PUT", body: JSON.stringify({ name: plug.name, serverId: plug.serverId, durationSeconds: plug.durationSeconds ?? plug.days * 86400, dataLimitGb: plug.dataLimitGb, serverIds: plug.servers?.map((server) => server.serverId) ?? [plug.serverId], active, note: plug.note ?? "", speedTier: plug.speedTier ?? "FAST" }) });
      setSuccess(active ? `${plug.name} unlocked and available to installs after refresh.` : `${plug.name} locked; it will no longer be offered after installs refresh.`); await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not update TWEAKS status."); }
    finally { setBusy(false); }
  }

  async function createServer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError(""); setSuccess("");
    try {
      const configuration = protocol === "vless" || protocol === "v2ray/tcp" ? v2rayJson : protocol === "tls_sni" ? JSON.stringify({ ...(tlsSniConfig.name.trim() ? { name: tlsSniConfig.name.trim() } : {}), address: tlsSniConfig.address.trim(), port: Number(tlsSniConfig.port), host: tlsSniConfig.host.trim(), sni: tlsSniConfig.sni.trim(), insecure: tlsSniConfig.insecure, pin: tlsSniConfig.pin.trim(), utls: tlsSniConfig.utls, server: tlsSniConfig.server.trim(), token: tlsSniConfig.token, pinnedHere: tlsSniConfig.pinnedHere, ipv6: tlsSniConfig.ipv6, host_headers: tlsSniConfig.hostHeadersText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) }) : protocol === "vless_proxy"
        ? JSON.stringify({ target: proxyTarget.trim(), uuid: proxyUuid.trim(), serverName: proxyServerName.trim(), proxy: proxyAddress.trim(), payload: proxyPayload })
        : JSON.stringify({ host: sshHost.trim(), port: Number(sshPort), username: sshUsername.trim(), sniHostname: sshSniHostname.trim(), password: sshPassword, privateKey: sshPrivateKey });
      if (editingServer) {
        await api(`/api/admin/servers/${editingServer.id}/config`, { method: "PUT", body: JSON.stringify({ name: serverName, configuration }) });
        const savedName = serverName;
        setEditingServer(null);
        setServerName(""); setProtocol("vless"); setV2rayJson("{\n  \"outbounds\": []\n}");
        setTlsSniConfig(emptyTlsSniPanelConfig);
        setProxyTarget(""); setProxyUuid(""); setProxyServerName("");
        setProxyAddress("102.132.104.41:8080");
        setProxyPayload("CONNECT [host_port] HTTP/1.1[crlf]Host: m.ring.md:443[crlf]User-Agent: FBAV/0.0.0[crlf]X-IORG-BSID: @mrdiehard[crlf][crlf]");
        setSshHost(""); setSshPort("22"); setSshSniHostname(""); setSshUsername(""); setSshPassword(""); setSshPrivateKey("");
        try {
          await load();
          setSuccess(`${savedName} saved. The catalogue refreshed; connected customer installs will pick up the latest configuration on their next automatic check, and changed TWEAKS will restart with it.`);
        } catch (cause) {
          setSuccess(`${savedName} was saved, but the catalogue could not refresh. Use Refresh to reload it.`);
          setError(cause instanceof Error ? cause.message : "The server was saved, but the catalogue could not refresh.");
        }
      } else {
        await api("/api/admin/servers", { method: "POST", body: JSON.stringify({ name: serverName, protocol, configuration }) });
        setSuccess("Server added to the Owner catalogue. It can now be selected for customers.");
        setServerName("");
        setProtocol("vless"); setV2rayJson("{\n  \"outbounds\": []\n}");
        setTlsSniConfig(emptyTlsSniPanelConfig);
        setProxyTarget(""); setProxyUuid(""); setProxyServerName("");
        setProxyAddress("102.132.104.41:8080");
        setProxyPayload("CONNECT [host_port] HTTP/1.1[crlf]Host: m.ring.md:443[crlf]User-Agent: FBAV/0.0.0[crlf]X-IORG-BSID: @mrdiehard[crlf][crlf]");
        setSshHost(""); setSshPort("22"); setSshSniHostname(""); setSshUsername(""); setSshPassword(""); setSshPrivateKey("");
        try { await load(); }
        catch (cause) {
          setSuccess("Server saved, but the catalogue could not refresh. Use Refresh to reload it.");
          setError(cause instanceof Error ? cause.message : "The server was saved, but the catalogue could not refresh.");
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save server.");
    } finally { setBusy(false); }
  }

  async function beginServerEdit(server: Server) {
    setBusy(true); setError(""); setSuccess("");
    try {
      const result = await api<{ configuration: string }>(`/api/admin/servers/${server.id}/config`);
      const config = JSON.parse(result.configuration) as { host?: string; port?: number; username?: string; sniHostname?: string; password?: string; privateKey?: string; target?: string; uuid?: string; serverName?: string; proxy?: string; payload?: string };
      setEditingServer(server); setServerName(server.name); setProtocol(server.protocol);
      if (server.protocol === "vless" || server.protocol === "v2ray/tcp") setV2rayJson(JSON.stringify(JSON.parse(result.configuration), null, 2));
      if (server.protocol === "tls_sni") {
        const tls = JSON.parse(result.configuration) as Record<string, unknown>;
        setTlsSniConfig({ name: typeof tls.name === "string" ? tls.name : "", address: typeof tls.address === "string" ? tls.address : "", port: String(tls.port ?? 443), host: typeof tls.host === "string" ? tls.host : "", sni: typeof tls.sni === "string" ? tls.sni : "", insecure: tls.insecure === true, pin: typeof tls.pin === "string" ? tls.pin : "", utls: typeof tls.utls === "string" ? tls.utls : "Android", server: typeof tls.server === "string" ? tls.server : "", token: typeof tls.token === "string" ? tls.token : "", pinnedHere: tls.pinnedHere === true, ipv6: tls.ipv6 === true, hostHeadersText: Array.isArray(tls.host_headers) ? tls.host_headers.filter((header): header is string => typeof header === "string").join("\n") : "" });
      }
      if (server.protocol === "vless_proxy") {
        setProxyTarget(config.target ?? ""); setProxyUuid(config.uuid ?? ""); setProxyServerName(config.serverName ?? "");
        setProxyAddress(config.proxy ?? ""); setProxyPayload(config.payload ?? "");
      }
      if (server.protocol === "ssh") {
        setSshHost(config.host ?? ""); setSshPort(String(config.port ?? 22)); setSshSniHostname(config.sniHostname ?? "");
        setSshUsername(config.username ?? ""); setSshPassword(config.password ?? ""); setSshPrivateKey(config.privateKey ?? "");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load server settings.");
    } finally { setBusy(false); }
  }

  function cancelServerEdit() {
    setEditingServer(null); setServerName(""); setProtocol("vless");
    setV2rayJson("{\n  \"outbounds\": []\n}"); setProxyTarget(""); setProxyUuid(""); setProxyServerName("");
    setTlsSniConfig(emptyTlsSniPanelConfig);
    setProxyAddress("102.132.104.41:8080");
    setProxyPayload("CONNECT [host_port] HTTP/1.1[crlf]Host: m.ring.md:443[crlf]User-Agent: FBAV/0.0.0[crlf]X-IORG-BSID: @mrdiehard[crlf][crlf]");
    setSshHost(""); setSshPort("22"); setSshSniHostname(""); setSshUsername(""); setSshPassword(""); setSshPrivateKey("");
    setError(""); setSuccess("");
  }

  async function setServerActive(server: Server, active: boolean) {
    setBusy(true); setError(""); setSuccess("");
    try {
      await api(`/api/admin/servers/${server.id}/status`, { method: "POST", body: JSON.stringify({ active }) });
      setSuccess(active ? "Server enabled." : "Server disabled; new assignments and authorizations will be blocked.");
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update server.");
    } finally { setBusy(false); }
  }

  async function deleteServer(server: Server) {
    if (!await openPanelConfirm("Delete server", `Permanently delete “${server.name}”? It can only be deleted after it is removed from all customer assignments and TWEAKS.`, "Delete server")) return;
    setBusy(true); setError(""); setSuccess("");
    try {
      await api(`/api/admin/servers/${server.id}`, { method: "DELETE" });
      setSuccess(`Server ${server.name} deleted.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete server.");
    } finally { setBusy(false); }
  }

  async function createAdmin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError(""); setSuccess("");
    try {
      const result = await api<{ accessCode: string }>("/api/admin/team", {
        method: "POST", body: JSON.stringify({ name: adminName.trim() }),
      });
      setGeneratedAccessName(adminName.trim());
      setGeneratedAccessCode(result.accessCode);
      setSuccess(`Access code generated for ${adminName.trim()}. Copy it now; it is only displayed once.`);
      setAdminName("");
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create Admin login.");
    } finally { setBusy(false); }
  }

  async function createSuperAdmin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = superAdminName.trim(), username = superAdminUsername.trim(), password = superAdminPassword;
    if (!name || !username || password.length < 12) { setError("Enter a display name and username, and a password of at least 12 characters."); return; }
    setBusy(true); setError(""); setSuccess("");
    try {
      await api("/api/admin/team", { method: "POST", body: JSON.stringify({ role: "super_admin", name, username, password }) });
      setSuperAdminName(""); setSuperAdminUsername(""); setSuperAdminPassword("");
      setSuccess(`Super Admin account created for ${username}. They can sign in on the Website or native Panel with this username and password.`);
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not create Super Admin account."); }
    finally { setBusy(false); }
  }

  async function rotateAdminCode(account: PanelAccount) {
    if (account.role !== "admin") return;
    if (!await openPanelConfirm("Rotate Admin access code", `Generate a new access code for ${account.username}? The old code will stop working and their active sessions will be signed out.`, "Rotate code")) return;
    setBusy(true); setError(""); setSuccess("");
    try {
      const result = await api<{ accessCode: string }>(`/api/admin/team/${account.userId}/access-code`, { method: "POST", body: JSON.stringify({}) });
      setGeneratedAccessName(account.username);
      setGeneratedAccessCode(result.accessCode);
      setSuccess(`New access code generated for ${account.username}. Copy it now.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not generate the access code.");
    } finally { setBusy(false); }
  }

  async function copyAccessCode() {
    if (!generatedAccessCode) return;
    try {
      await navigator.clipboard.writeText(generatedAccessCode);
      setSuccess("Access code copied to clipboard.");
    } catch {
      setError("Clipboard unavailable. Select the access code and copy it manually.");
    }
  }

  async function copyCustomerDeviceId(customer: Customer) {
    if (!customer.deviceId) { setError("This customer has no linked Device ID to copy."); return; }
    setError("");
    try {
      await navigator.clipboard.writeText(customer.deviceId);
      setSuccess(`Device ID copied for ${customer.name}.`);
    } catch {
      setError("Clipboard access is unavailable. Check browser permissions and try again.");
    }
  }

  async function setAdminAccess(account: PanelAccount, active: boolean) {
    const roleName = account.role === "super_admin" ? "Super Admin" : "Admin";
    if (!await openPanelConfirm(active ? "Enable account access" : "Disable account access", `${active ? "Enable" : "Disable"} ${roleName} access for ${account.username}? ${active && account.role === "admin" ? "A fresh one-time access code will be generated; the Admin must sign in again." : "Their current sessions will be cleared when access is disabled."}`, active ? "Enable access" : "Disable access")) return;
    setBusy(true); setError(""); setSuccess("");
    try {
      const result = await api<{ accessCode?: string }>(`/api/admin/team/${account.userId}/access`, { method: "POST", body: JSON.stringify({ active }) });
      setGeneratedAccessCode(result.accessCode ?? "");
      setGeneratedAccessName(result.accessCode ? account.username : "");
      setSuccess(`${roleName} access ${active ? "enabled" : "disabled"} for ${account.username}.${result.accessCode ? " Copy the new one-time access code below." : ""}`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update Admin access.");
    } finally { setBusy(false); }
  }


  function beginAdminServerAccess(account: PanelAccount) { setServerAccessAdmin(account); setAdminServerSelection(account.serverIds ?? []); setError(""); setSuccess(""); }
  async function saveAdminServerAccess(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!serverAccessAdmin) return; setBusy(true); setError(""); setSuccess("");
    try { await api(`/api/admin/team/${serverAccessAdmin.userId}/servers`, { method: "POST", body: JSON.stringify({ serverIds: adminServerSelection }) }); setSuccess(`Server access saved for ${serverAccessAdmin.username}.`); setServerAccessAdmin(null); await load(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not update server access."); } finally { setBusy(false); }
  }

  async function deleteAdmin(account: PanelAccount) {
    const superAdmin = account.role === "super_admin";
    if (!await openPanelConfirm(superAdmin ? "Delete Super Admin account" : "Delete revoked account", `Delete the sign-in account for ${account.username}? This cannot be undone. ${superAdmin ? "Their sessions will be revoked immediately; workspace/customer records and audit history will be retained." : "Customer records and audit history will be retained."}`, "Delete account")) return;
    setBusy(true); setError(""); setSuccess("");
    try {
      await api(`/api/admin/team/${account.userId}`, { method: "DELETE" });
      setSuccess(`${superAdmin ? "Super Admin sign-in" : "Account"} deleted for ${account.username}. Customer records and audit history were retained.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete Admin account.");
    } finally { setBusy(false); }
  }

  const latestActivityByDevice = useMemo(() => {
    const latest = new Map<string, ActivitySession>();
    for (const session of activityData?.sessions ?? []) {
      const prior = latest.get(session.deviceId);
      if (!prior || new Date(session.updatedAt).getTime() > new Date(prior.updatedAt).getTime()) latest.set(session.deviceId, session);
    }
    return latest;
  }, [activityData]);
  const customerActivitySpeed = sumRatesWithPrefix(activityRates, activityReadyEntities, "device:");
  const plugActivitySpeed = sumRatesWithPrefix(activityRates, activityReadyEntities, "plug:");
  const totalActivitySpeed = {
    downloadBytesPerSecond: customerActivitySpeed.downloadBytesPerSecond + (canManageResources ? plugActivitySpeed.downloadBytesPerSecond : 0),
    uploadBytesPerSecond: customerActivitySpeed.uploadBytesPerSecond + (canManageResources ? plugActivitySpeed.uploadBytesPerSecond : 0),
    ready: customerActivitySpeed.ready || (canManageResources && plugActivitySpeed.ready),
  };

  const heading = section === "overview" ? "Overview" : section === "activity" ? "Activity" : section === "customers" ? "Customers" : section === "servers" ? "Server catalogue" : section === "manager" ? "MANAGER" : "Admin accounts";
  const description = section === "activity"
    ? "Watch recent customer usage reports and observed counter-based speeds across devices in this workspace."
    : section === "overview"
    ? "Recently reported session usage and combined bandwidth totals, alongside your server and customer overview."
    : section === "customers"
    ? "Manage customer access and messages. Send individual notes or a broadcast to all active customer accounts."
    : section === "manager"
      ? "Set global daily, weekly and monthly usage caps for customer accounts and shared TWEAKS."
    : section === "servers"
      ? "Only Owners and Super Admins can add or change their server catalogue. Admins can choose active entries for customers."
      : "Owners create Admin and Super Admin accounts; Super Admins create child Admin accounts.";

  return <div className="management-page">
    <section className="page-heading management-heading">
      <div><div className="eyebrow">{isOwner ? "OWNER CONTROL" : isSuperAdmin ? "SUPER ADMIN WORKSPACE" : "ADMIN WORKSPACE"}</div><h1>{heading}</h1><p>{description}</p>{section === "customers" && isOwner && selectedAdmin && <p className="workspace-context-caption">Managing the private customer workspace for {selectedAdmin.username}.</p>}</div>
      <span className={`role-chip ${isOwner ? "owner" : "admin"}`}>{isOwner ? "OWNER" : isSuperAdmin ? "SUPER ADMIN" : "ADMIN"}</span>
    </section>
    {error && <div className="alert alert-error management-alert" role="alert">{error}<button onClick={() => setError("")} aria-label="Dismiss error">×</button></div>}
    {success && <div className="management-success" role="status">{success}<button onClick={() => setSuccess("")} aria-label="Dismiss message">×</button></div>}
    {loading ? <div className="management-loading"><span className="loader" />Loading management data…</div> : <>
      {section === "overview" && <section className="overview-dashboard" aria-label="Workspace overview">
        <div className="overview-page-actions"><p>{isOwner ? "Refresh usage reports, customer totals, server availability, and TWEAKS data." : "Refresh your customer totals, assigned server availability, and usage reports."}</p><button type="button" className="refresh-button" onClick={() => void refreshOverviewAll()} disabled={overviewRefreshing} aria-label="Refresh all Overview data"><span>↻</span>{overviewRefreshing ? "Refreshing…" : "Refresh overview"}</button></div>
        <div className="overview-stats overview-usage-stats">
          <article className="overview-stat"><span className="overview-stat-icon green">◉</span><div><span>Recently reporting sessions</span><strong>{overviewData ? overviewData.activeSessionCount.toLocaleString() : "—"}</strong><small>Usage updates received in the last 2 minutes</small></div></article>
          <article className="overview-stat"><span className="overview-stat-icon blue">↓</span><div><span>{isOwner ? "Reported download" : "Your customers’ reported download"}</span><strong>{overviewData ? formatUsage(overviewData.bandwidth.downloadBytes) : "—"}</strong><small>Historical session counters</small></div></article>
          <article className="overview-stat"><span className="overview-stat-icon blue">↑</span><div><span>{isOwner ? "Reported upload" : "Your customers’ reported upload"}</span><strong>{overviewData ? formatUsage(overviewData.bandwidth.uploadBytes) : "—"}</strong><small>Historical session counters</small></div></article>
          <article className="overview-stat"><span className="overview-stat-icon amber">⌁</span><div><span>{isOwner ? "Combined reported bandwidth" : "Your customers’ combined bandwidth"}</span><strong>{overviewData ? formatUsage(overviewData.bandwidth.combinedBytes) : "—"}</strong><small>Download + upload</small></div></article>
          <article className="overview-stat"><span className="overview-stat-icon blue">♙</span><div><span>Customers</span><strong>{overviewData?.customerCount ?? "—"}</strong><small>{isOwner ? "Customer assignments in the panel" : "Customer assignments you created"}</small></div></article>
          <article className="overview-stat"><span className="overview-stat-icon green">◈</span><div><span>{isOwner ? "Active servers" : "Your customers’ active servers"}</span><strong>{overviewData?.activeServerCount ?? "—"}</strong><small>{isOwner ? "Available for new assignments" : "Servers assigned to your customers"}</small></div></article>
        </div>
        <section className="content-card overview-report-card" aria-labelledby="overview-reports-heading">
          <div className="card-header overview-report-header"><div><div className="overview-section-label">USAGE REPORTING</div><h2 id="overview-reports-heading">{isOwner ? "Recently reporting sessions" : "Your customers’ recent sessions"}</h2><p>Based on usage-counter updates received within the last {Math.round((overviewData?.reportingWindowSeconds ?? 120) / 60)} minutes—not verified VPN connection status.</p></div><div className="overview-refresh"><span>{overviewData ? `Updated ${new Date(overviewData.refreshedAt).toLocaleString()}` : "Loading reports…"}</span><button className="refresh-button" onClick={() => void refreshOverview()} aria-label="Refresh usage reports"><span>↻</span> Refresh reports</button></div></div>
          {overviewError && <div className="alert alert-error overview-report-error" role="status">Usage reports could not be refreshed: {overviewError}</div>}
          <div className="table-wrap"><table className="management-table overview-session-table"><thead><tr><th>{isOwner ? "SOURCE" : "TYPE"}</th><th>{isOwner ? "USER / PLUG" : "CUSTOMER"}</th><th>SERVER</th><th>SESSION DOWNLOAD</th><th>SESSION UPLOAD</th><th>LAST USAGE REPORT</th></tr></thead><tbody>
            {overviewData?.recentSessions.map((session) => <tr key={`${session.source}-${session.sessionId}`}><td>{session.source === "customer" ? "Customer" : "TWEAKS"}<span className="table-subtext">Session · {session.sessionId.slice(0, 8)}</span></td><td><strong>{session.label}</strong></td><td>{session.serverName}</td><td>{formatUsage(session.downloadBytes)}</td><td>{formatUsage(session.uploadBytes)}</td><td>{new Date(session.updatedAt).toLocaleString()}<span className="reporting-status">Reporting recently</span></td></tr>)}
          </tbody></table>{overviewData && overviewData.recentSessions.length === 0 && <div className="empty-state"><strong>No recent usage reports</strong><span>No usage counters have updated within the last 2 minutes.</span></div>}{!overviewData && !overviewError && <div className="empty-state"><strong>Loading recent usage reports</strong></div>}</div>
          {overviewData && (!overviewData.usageTablesAvailable.customer || (isOwner && overviewData.usageTablesAvailable.freePlug === false)) && <div className="overview-note"><strong>Some session usage data is unavailable</strong><span>{[!overviewData.usageTablesAvailable.customer ? "Customer" : "", isOwner && overviewData.usageTablesAvailable.freePlug === false ? "TWEAKS" : ""].filter(Boolean).join(" and ")} session totals are not included because usage tracking is not configured for those sessions. Existing plug and customer records have not been changed.</span></div>}
          <div className="overview-report-footnote">Bandwidth totals are sums of reported session counters; they are not instantaneous speeds. This dashboard does not verify that a tunnel is currently connected.</div>
        </section>
        <div className="overview-section-label">WORKSPACES</div>
        <div className="overview-links">
          <button type="button" className="overview-link-card" onClick={() => onNavigate("customers")}><span className="overview-link-icon">♙</span><span className="overview-link-copy"><strong>Manage customers</strong><small>Review access, assignments, expiry and customer messages.</small></span><span className="overview-arrow" aria-hidden="true">→</span></button>
          <button type="button" className="overview-link-card" onClick={() => onNavigate("servers")}><span className="overview-link-icon">◈</span><span className="overview-link-copy"><strong>Server catalogue</strong><small>{isOwner ? "Configure servers and manage availability." : "Review the servers available for customer access."}</small></span><span className="overview-arrow" aria-hidden="true">→</span></button>
          {isOwner && <button type="button" className="overview-link-card" onClick={() => onNavigate("team")}><span className="overview-link-icon owner-icon">♧</span><span className="overview-link-copy"><strong>Admin accounts <span className="overview-owner-tag">OWNER</span></strong><small>Create and manage Admin sign-in accounts.</small></span><span className="overview-arrow" aria-hidden="true">→</span></button>}
        </div>
        {customers.length === 0 && servers.length === 0 && <div className="overview-note"><strong>Your workspace is ready to configure</strong><span>No customer assignments or servers are configured yet. Use the workspace links above to get started.</span></div>}
      </section>}
      {section === "activity" && <section className="activity-dashboard" aria-label="Workspace Activity">
        <div className="overview-page-actions"><p>{activityError ? `Refresh delayed: ${activityError}. Showing the last successful snapshot.` : `Refreshing every ${activityData?.refreshIntervalSeconds ?? 3} seconds.`} Speeds are calculated from reported counter changes.</p><button type="button" className="refresh-button" onClick={() => void load()} aria-label="Refresh Activity data"><span>↻</span>Refresh Activity</button></div>
        <div className="overview-stats activity-stats">
          <article className="overview-stat"><span className="overview-stat-icon green">◉</span><div><span>Online customer devices</span><strong>{activityData?.customerUsageAvailable ? onlineActivityDevices.size.toLocaleString() : "—"}</strong><small>{activityData ? `${activityData.devices.length.toLocaleString()} assigned in this workspace` : "Waiting for reports"}</small></div></article>
          <article className="overview-stat"><span className="overview-stat-icon blue">♙</span><div><span>All customer devices</span><strong>{activityData ? activityData.devices.length.toLocaleString() : "—"}</strong><small>Assigned in your customer workspace</small></div></article>
          <article className="overview-stat"><span className="overview-stat-icon blue">↓</span><div><span>Observed download rate</span><strong>{!activityData?.customerUsageAvailable ? "Unavailable" : totalActivitySpeed.ready ? formatActivityRate(totalActivitySpeed.downloadBytesPerSecond) : activityData.sessions.length ? "Measuring…" : "No recent reports"}</strong><small>Counter delta per second</small></div></article>
          <article className="overview-stat"><span className="overview-stat-icon amber">↑</span><div><span>Observed upload rate</span><strong>{!activityData?.customerUsageAvailable ? "Unavailable" : totalActivitySpeed.ready ? formatActivityRate(totalActivitySpeed.uploadBytesPerSecond) : activityData.sessions.length ? "Measuring…" : "No recent reports"}</strong><small>Counter delta per second</small></div></article>
          {canManageResources && <article className="overview-stat"><span className="overview-stat-icon green">⌁</span><div><span>Anonymous TWEAKS sessions</span><strong>{activityData?.freePlugUsageAvailable ? activityData.freePlugSessions.length.toLocaleString() : activityData?.freePlugUsageAvailable === false ? "—" : "—"}</strong><small>Sessions, not identifiable devices</small></div></article>}
        </div>
        {activityData && !activityData.customerUsageAvailable && <div className="overview-note activity-note"><strong>Customer usage reporting is unavailable</strong><span>The assigned Device ID roster is still shown, but online status and live rates cannot be determined because the customer usage-session table is unavailable. No migration was run.</span></div>}
        <section className="content-card overview-report-card" aria-labelledby="activity-devices-heading">
          <div className="card-header overview-report-header"><div><div className="overview-section-label">CUSTOMER DEVICE ASSIGNMENTS</div><h2 id="activity-devices-heading">Assigned devices and registration</h2><p>“Recent report” means an approved assigned device sent a usage report within the last {reportWindowLabel(activityData?.reportingWindowSeconds ?? 30)}; it does not verify a live VPN tunnel.</p></div><div className="overview-refresh"><span>{activityData ? `API snapshot ${reportAgeLabel(activityData.refreshedAt)}${activityError ? " · stale" : ""}` : "Waiting for Activity data…"}</span></div></div>
          <div className="table-wrap"><table className="management-table activity-device-table"><thead><tr><th>CUSTOMER / DEVICE</th><th>SERVER</th><th>STATUS</th><th>DOWNLOAD</th><th>UPLOAD</th><th>LAST USAGE REPORT / APP CHECK-IN</th></tr></thead><tbody>
            {activityData?.devices.map((device) => {
              const report = latestActivityByDevice.get(device.deviceId);
              const online = activityData.customerUsageAvailable && onlineActivityDevices.has(device.deviceId);
              const statusLabel = device.status === "not_registered" ? "Not registered" : device.status !== "approved"
                ? device.status[0].toUpperCase() + device.status.slice(1)
                : !activityData.customerUsageAvailable ? "Unknown"
                : online ? "Recent report" : "No recent report";
              const statusClass = online ? "approved" : device.status === "pending" || device.status === "not_registered" ? "pending" : device.status === "rejected" ? "rejected" : "revoked";
              const rate = activityRates[`device:${device.deviceId}`];
              const rateReady = activityReadyEntities.has(`device:${device.deviceId}`);
              return <tr key={device.deviceId}>
                <td><strong>{device.customerName}</strong><span className="table-subtext">{device.label || "Nexus Lite device"} · {device.deviceId}</span></td>
                <td>{device.serverName ?? "—"}{device.serverActive === false || device.serverActive === 0 ? <span className="table-subtext">Server disabled</span> : null}</td>
                <td><span className={`status-badge ${statusClass}`}><i />{statusLabel}</span></td>
                <td>{rateReady && rate ? formatActivityRate(rate.downloadBytesPerSecond) : report ? formatUsage(report.downloadBytes) : "—"}<span className="table-subtext">{rateReady && rate ? "Measured rate" : report ? "Recent session total" : "No recent report"}</span></td>
                <td>{rateReady && rate ? formatActivityRate(rate.uploadBytesPerSecond) : report ? formatUsage(report.uploadBytes) : "—"}<span className="table-subtext">{rateReady && rate ? "Measured rate" : report ? "Recent session total" : "No recent report"}</span></td>
                <td>{report ? new Date(report.updatedAt).toLocaleString() : activityData.customerUsageAvailable ? "No recent usage report" : "Unavailable"}<span className="table-subtext">{report ? `Usage report ${reportAgeLabel(report.updatedAt)} · ` : ""}App check-in: {device.lastSeenAt ? new Date(device.lastSeenAt).toLocaleString() : "Never"}</span></td>
              </tr>;
            })}
          </tbody></table>{activityData?.devices.length === 0 && <div className="empty-state"><strong>No customer-assigned Device IDs</strong><span>Device IDs linked to customer assignments in this workspace will appear here.</span></div>}{!activityData && <div className="empty-state"><strong>Loading Activity reports</strong></div>}</div>
          <div className="overview-report-footnote">Assigned Device IDs remain visible before app registration. Online status requires approval and a report inside the {reportWindowLabel(activityData?.reportingWindowSeconds ?? 30)} freshness window. Until a second counter snapshot is available, the table shows the real recent session total instead of inventing a speed.</div>
        </section>
        {canManageResources && <section className="content-card overview-report-card" aria-labelledby="activity-free-plugs-heading">
          <div className="card-header overview-report-header"><div><div className="overview-section-label">OWNER-ONLY · ANONYMOUS</div><h2 id="activity-free-plugs-heading">TWEAKS usage sessions</h2><p>These reports identify a shared plug and anonymous session only; they cannot be counted as distinct devices.</p></div></div>
          {activityData?.freePlugUsageAvailable === false && <div className="overview-note activity-note"><strong>TWEAKS usage reporting is unavailable</strong><span>The anonymous usage-session table is missing. No migration was run.</span></div>}
          <div className="table-wrap"><table className="management-table activity-plug-table"><thead><tr><th>SHARED PLUG</th><th>SERVER</th><th>RECENT SESSIONS</th><th>AGGREGATE DOWNLOAD</th><th>AGGREGATE UPLOAD</th><th>LAST USAGE REPORT</th></tr></thead><tbody>
            {freePlugActivitySummaries.map((plug) => {
              const rate = activityRates[`plug:${plug.freePlugId}`];
              const rateReady = activityReadyEntities.has(`plug:${plug.freePlugId}`);
              return <tr key={plug.freePlugId}><td><strong>{plug.plugName}</strong><span className="table-subtext">Anonymous sessions</span></td><td>{plug.serverName}</td><td>{plug.sessionCount.toLocaleString()}</td><td>{rateReady && rate ? formatActivityRate(rate.downloadBytesPerSecond) : "—"}</td><td>{rateReady && rate ? formatActivityRate(rate.uploadBytesPerSecond) : "—"}</td><td>{new Date(plug.updatedAt).toLocaleString()}</td></tr>;
            })}
          </tbody></table>{activityData && activityData.freePlugUsageAvailable && freePlugActivitySummaries.length === 0 && <div className="empty-state"><strong>No recent TWEAKS reports</strong><span>No anonymous session counters updated in the last {reportWindowLabel(activityData.reportingWindowSeconds)}.</span></div>}</div>
          <div className="overview-report-footnote">TWEAKS rates are aggregated per shared plug from recent anonymous session counters; they are not per-device speeds.</div>
        </section>}
      </section>}
      {section === "customers" && <>
        {isOwner && <section className="content-card management-card">
          <div className="card-header"><div><h2>Device ID bans</h2><p>Banned IDs cannot be assigned or authorized. Connected apps stop on their next successful check-in.</p></div></div>
          <form className="management-form customer-form" onSubmit={(event) => { event.preventDefault(); setBusy(true); setError(""); void api("/api/admin/device-bans", { method: "POST", body: JSON.stringify({ deviceId: banDeviceId.trim() }) }).then(async () => { setBanDeviceId(""); setSuccess("Device ID banned. Its app will stop on its next check-in."); const result = await api<{ bans: typeof deviceBans }>("/api/admin/device-bans"); setDeviceBans(result.bans); }).catch((cause) => setError(cause instanceof Error ? cause.message : "Could not ban Device ID.")).finally(() => setBusy(false)); }}>
            <label className="wide-field">Device ID to ban<input required minLength={36} maxLength={36} value={banDeviceId} onChange={(event) => setBanDeviceId(event.target.value)} placeholder="Paste the Nexus Lite Device ID" autoCapitalize="none" autoCorrect="off" spellCheck={false} /></label>
            <button className="revoke-button" type="submit" disabled={busy}>{busy ? "Saving…" : "Ban Device ID"}</button>
          </form>
          <div className="table-wrap"><table className="management-table"><thead><tr><th>BANNED DEVICE ID</th><th>REASON</th><th>BANNED AT</th><th>ACTION</th></tr></thead><tbody>{deviceBans.map((ban) => <tr key={ban.deviceId}><td>{ban.deviceId}</td><td>{ban.reason || "—"}</td><td>{new Date(ban.bannedAt).toLocaleString()}</td><td><button className="approve-button" disabled={busy} onClick={() => { setBusy(true); void api(`/api/admin/device-bans/${encodeURIComponent(ban.deviceId)}`, { method: "DELETE" }).then(async () => { setSuccess("Device ID unbanned."); const result = await api<{ bans: typeof deviceBans }>("/api/admin/device-bans"); setDeviceBans(result.bans); }).catch((cause) => setError(cause instanceof Error ? cause.message : "Could not unban Device ID.")).finally(() => setBusy(false)); }}>Unban</button></td></tr>)}</tbody></table>{deviceBans.length === 0 && <div className="empty-state"><strong>No banned Device IDs</strong></div>}</div>
        </section>}
        {(isOwner || isSuperAdmin) && <div className="workspace-context">{selectedAdmin ? <><span>Managing customers for <strong>{selectedAdmin.username}</strong></span><button type="button" className="refresh-button" onClick={() => setSelectedAdmin(null)}>Return to my customers</button></> : <span>Customer workspace: <strong>your own customers</strong>. Select an Admin account below to manage their separate workspace.</span>}</div>}
        <section className="content-card management-card creation-card customer-creation-card">
          <div className="card-header"><div><h2>{selectedAdmin ? `Create customer access for ${selectedAdmin.username}` : "Create customer access"}</h2><p>Paste the Device ID shown in Nexus Lite Settings, grant one or more active servers, and choose the initial server.</p></div></div>
          <form className="management-form customer-form" onSubmit={(event) => void createCustomer(event)}>
            <label>Customer name<input required maxLength={191} value={customerName} onChange={(event) => setCustomerName(event.target.value)} placeholder="e.g. Samkelo Wabo" /></label>
            <label className="wide-field">Nexus Lite Device ID<input required minLength={36} maxLength={36} pattern="[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}" value={customerDeviceId} onChange={(event) => setCustomerDeviceId(event.target.value)} placeholder="Paste the ID from Settings → Device ID" autoCapitalize="none" autoCorrect="off" spellCheck={false} /></label>
            <p className="inline-note wide-field">Treat this ID as private: it authorizes access to this customer's assigned VPN config.</p>
            <fieldset className="server-access-field wide-field"><legend>Servers assigned to this customer</legend><div className="server-access-options">{availableServers.map((server) => <label className="server-access-option" key={server.id}><input type="checkbox" checked={customerServerIds.includes(server.id)} onChange={(event) => toggleCreateServer(server.id, event.target.checked)} /><span><strong>{server.name}</strong><small>{protocolLabel(server.protocol)} · {server.speedTier === "SLOW" ? "SLOW 🦥" : "FAST ⚡"}</small></span></label>)}</div></fieldset>
            <label className="wide-field">Initial server<select required value={serverId} onChange={(event) => setServerId(event.target.value)}><option value="">Select from assigned servers</option>{availableServers.filter((server) => customerServerIds.includes(server.id)).map((server) => <option key={server.id} value={server.id}>{server.name} · {protocolLabel(server.protocol)} · {server.speedTier === "SLOW" ? "SLOW 🦥" : "FAST ⚡"}</option>)}</select></label>
            <label>Days<input required type="number" min="0" max="36500" step="1" value={customerDurationDays} onChange={(event) => setCustomerDurationDays(event.target.value)} /></label><label>Hours<input required type="number" min="0" max="23" step="1" value={customerDurationHours} onChange={(event) => setCustomerDurationHours(event.target.value)} /></label><label>Minutes<input required type="number" min="0" max="59" step="1" value={customerDurationMinutes} onChange={(event) => setCustomerDurationMinutes(event.target.value)} /></label><label>Seconds<input required type="number" min="0" max="59" step="1" value={customerDurationSeconds} onChange={(event) => setCustomerDurationSeconds(event.target.value)} /></label>
            <label>Data limit<input required type="number" min="0.000001" step="0.000001" value={dataLimitGb} onChange={(event) => setDataLimitGb(event.target.value)} /></label><label>Unit<select value={customerDataUnit} onChange={(event) => setCustomerDataUnit(event.target.value as "KB" | "MB" | "GB" | "TB")}><option>KB</option><option>MB</option><option>GB</option><option>TB</option></select></label>
            <label className="wide-field">Note shown in Nexus Lite<textarea rows={3} maxLength={1000} value={customerNote} onChange={(event) => setCustomerNote(event.target.value)} placeholder="Optional message shown beneath the assigned server" /></label>
            <button className="primary-button management-submit" type="submit" disabled={busy || availableServers.length === 0 || customerServerIds.length === 0 || !customerServerIds.includes(serverId)}>{busy ? "Saving…" : "Create customer"}</button>
          </form>
          {availableServers.length === 0 && <div className="inline-note">No active Owner servers are available. Ask the Owner to add or enable a server first.</div>}
          <div className="inline-note">Usage shown below resets each Monday at local midnight. Data-limit enforcement remains cumulative and uses lifetime usage, not the weekly display.</div>
        </section>
        <section className="content-card management-card">
          <div className="card-header"><div><h2>Customer assignments</h2><p>Customers can choose any server granted to their Device ID; configurations stay locked.</p></div><div className="management-card-actions"><button className="approve-button" disabled={busy} onClick={() => { setBroadcastDialogOpen(true); setBroadcastMessage(""); setBroadcastAudience("customers"); setError(""); setSuccess(""); }}>Message customers</button><button className="refresh-button" onClick={() => void load()}><span>↻</span> Refresh</button></div></div>
          <div className="toolbar"><label className="search-box"><span aria-hidden="true">⌕</span><input type="search" aria-label="Search customers by name or Device ID" placeholder="Search name or Device ID" value={customerSearch} onChange={(event) => setCustomerSearch(event.target.value)} /></label><span className="table-search-hint">Searches this workspace by customer name or Device ID</span></div>
          <div className="table-wrap"><table className="management-table"><thead><tr><th>CUSTOMER / DEVICE</th><th>DEFAULT / ASSIGNED SERVERS</th><th>EXPIRES</th><th>DATA LIMIT</th><th>THIS WEEK · DOWN / UP</th><th>LAST SEEN</th><th>STATUS</th><th>ACTIONS</th></tr></thead><tbody>
            {customers.map((customer) => <tr key={customer.id}>
              <td><strong>{customer.name}</strong><span className="table-subtext">{customer.deviceLinked ? "Nexus Lite Device ID linked" : "No Device ID linked"}</span>{customer.deviceId && <button type="button" className="copy-device-id" title="Copy Device ID" aria-label={`Copy Device ID for ${customer.name}`} onClick={() => void copyCustomerDeviceId(customer)}><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></svg></button>}{customer.note && <span className="table-subtext">Note: {customer.note}</span>}</td>
              <td><strong>{customer.serverName}</strong><span className="table-subtext">{protocolLabel(customer.serverProtocol)}{!customer.serverActive ? " · disabled" : ""}</span><span className="table-subtext">{customer.serverIds?.length ?? 1} assigned server{(customer.serverIds?.length ?? 1) === 1 ? "" : "s"}</span></td>
              <td>{formatDate(customer.expiresAt)}</td>
              <td>{formatLimit(customer.dataLimitBytes)}<span className="table-subtext">cumulative data cap</span></td>
              <td><span className="table-subtext">Today · ↓ {formatUsage(customer.todayDownloadBytes ?? "0")} / ↑ {formatUsage(customer.todayUploadBytes ?? "0")}</span><span className="table-subtext">Last 7 days · ↓ {formatUsage(customer.rollingSevenDaysDownloadBytes ?? "0")} / ↑ {formatUsage(customer.rollingSevenDaysUploadBytes ?? "0")}</span><span className="table-subtext">This week · ↓ {formatUsage(customer.downloadBytes)} / ↑ {formatUsage(customer.uploadBytes)} · resets Monday</span><span className="table-subtext">Cumulative · {formatUsage(String(usageBytes(customer)))}</span></td>
              <td>{formatLastSeen(customer.lastSeenAt).status}<span className="table-subtext">{formatLastSeen(customer.lastSeenAt).detail}</span></td>
              <td><span className={`status-badge ${customer.status === "active" && customer.serverActive ? "approved" : customer.status === "expired" ? "revoked" : "pending"}`}><i />{customer.status === "active" && !customer.serverActive ? "Server disabled" : customer.status[0].toUpperCase() + customer.status.slice(1)}</span></td>
              <td className="management-actions"><button className="approve-button" disabled={busy} onClick={() => beginCustomerEdit(customer)}>Edit</button> <button className="approve-button" disabled={busy} onClick={() => beginAllowanceAdjustment({ kind: "customer", item: customer })}>Adjust</button> <button className="approve-button" disabled={busy} onClick={() => { setMessageCustomer(customer); setCustomerMessage(""); setError(""); setSuccess(""); }}>Message</button> <button className={customer.active ? "revoke-button" : "approve-button"} disabled={busy} onClick={() => void setCustomerActive(customer, !customer.active)}>{customer.active ? "Lock" : "Unlock"}</button> <button className="revoke-button" disabled={busy} onClick={() => void deleteCustomer(customer)}>Delete</button></td>
            </tr>)}
          </tbody></table>{customers.length === 0 && <div className="empty-state"><strong>{customerSearch.trim() ? "No matching customers" : "No customers yet"}</strong><span>{customerSearch.trim() ? "Try a different name or Device ID." : "Paste a Nexus Lite Device ID and choose one or more active servers."}</span></div>}</div>
          <div className="table-footer"><span><strong>{customers.length}</strong> customer{customers.length === 1 ? "" : "s"}</span><span>Expired customers and disabled servers cannot authorize VPN access.</span></div>
        </section>
      </>}

      {section === "servers" && <>
        {canManageResources && <section className="content-card management-card creation-card tweaks-creation-card">
          <div className="card-header"><div><h2>Create shared TWEAKS</h2><p>Publish an enabled server to unassigned Nexus Lite installs. The data cap is shared across every user and device; the app shows aggregate usage only.</p></div></div>
          <form className="management-form server-form" onSubmit={(event) => void createFreePlug(event)}>
            <label>Plug name<input required maxLength={120} value={plugName} onChange={(event) => setPlugName(event.target.value)} placeholder="e.g. MTNXTEL" /></label>
            <fieldset className="server-access-field wide-field"><legend>Servers · chosen order is picker order</legend><div className="server-access-options">{freePlugServers.map((server) => <label className="server-access-option" key={server.id}><input type="checkbox" checked={plugServerIds.includes(server.id)} onChange={(event) => setPlugServerIds((current) => event.target.checked ? [...current, server.id] : current.filter((id) => id !== server.id))} /><span><strong>{server.name}</strong><small>{protocolLabel(server.protocol)}</small></span></label>)}</div></fieldset>
            <label>Days<input required type="number" min="0" max="36500" value={plugDays} onChange={(event) => setPlugDays(event.target.value)} /></label><label>Hours<input required type="number" min="0" max="23" value={plugHours} onChange={(event) => setPlugHours(event.target.value)} /></label><label>Minutes<input required type="number" min="0" max="59" value={plugMinutes} onChange={(event) => setPlugMinutes(event.target.value)} /></label><label>Seconds<input required type="number" min="0" max="59" value={plugSeconds} onChange={(event) => setPlugSeconds(event.target.value)} /></label>
            <label>Data limit<input required type="number" min="0.000001" step="0.000001" value={plugDataGb} onChange={(event) => setPlugDataGb(event.target.value)} /></label><label>Unit<select value={plugDataUnit} onChange={(event) => setPlugDataUnit(event.target.value as "KB" | "MB" | "GB" | "TB")}><option>KB</option><option>MB</option><option>GB</option><option>TB</option></select></label>
            <label>Speed label<select value={plugSpeedTier} onChange={(event) => setPlugSpeedTier(event.target.value as "FAST" | "SLOW")}><option value="FAST">FAST ⚡</option><option value="SLOW">SLOW 🦥</option></select></label>
            <label className="wide-field">Note shown in Nexus Lite<textarea rows={3} maxLength={1000} value={plugNote} onChange={(event) => setPlugNote(event.target.value)} placeholder="Optional message shown beneath the shared plug configuration" /></label>
            <button className="primary-button management-submit" type="submit" disabled={busy || !freePlugServers.length || !plugServerIds.length}>{busy ? "Saving…" : "Create TWEAKS"}</button>
          </form>
          <div className="inline-note">TWEAKS data limits are cumulative and shared across devices. When aggregate reported usage reaches the cap, new configurations are withheld and active Nexus Lite sessions disconnect on their next usage report. Usage is client-reported rather than independently metered at the gateway.</div>
          <div className="table-wrap"><table className="management-table"><thead><tr><th>PLUG</th><th>SERVER</th><th>CONFIGURED DAYS / DATA LIMIT</th><th>USAGE REPORT · TODAY / 7 DAYS / WEEK</th><th>CUMULATIVE USED</th><th>DATA REMAINING</th><th>STATUS</th><th>ACTIONS</th></tr></thead><tbody>{freePlugs.map((plug) => <tr key={plug.id}><td><strong>{plug.name}</strong>{plug.note && <span className="table-subtext">Note: {plug.note}</span>}</td><td>{(plug.servers?.length ? plug.servers.map((server) => `${server.serverName} · ${protocolLabel(server.protocol)}`).join(" / ") : `${plug.serverName} · ${protocolLabel(plug.protocol)}`)}</td><td>{plug.days} days / {plug.dataLimitGb} GB<span className="table-subtext">shared cumulative cap</span></td><td>{plug.usageAvailable === false ? "Unavailable" : <><span className="table-subtext">Today · {formatUsage(plug.todayUsedBytes ?? "0")}</span><span className="table-subtext">Last 7 days · {formatUsage(plug.rollingSevenDaysUsedBytes ?? "0")}</span><span className="table-subtext">This week · {formatUsage(plug.weeklyUsedBytes)} · resets Monday</span></>}<span className="table-subtext">{plug.usageAvailable === false ? "usage database migration required" : "shared usage across all devices"}</span></td><td>{plug.usageAvailable === false ? "Unavailable" : formatUsage(plug.usedBytes)}<span className="table-subtext">public total across all devices</span></td><td>{plug.usageAvailable === false ? "Unavailable" : formatUsage(plug.remainingBytes)}<span className="table-subtext">shared cap; enforcement follows reported usage</span></td><td>{plug.plugExpired ? "PLUG EXPIRED" : plug.active && plug.serverActive ? "Active" : plug.active ? "Server unavailable" : "Locked"}</td><td className="management-actions"><button className="approve-button" disabled={busy} onClick={() => beginAllowanceAdjustment({ kind: "tweak", item: plug })}>Adjust</button> {canManageResources && <><button className="approve-button" disabled={busy} onClick={() => beginFreePlugEdit(plug)}>Edit</button> <button className={plug.active ? "revoke-button" : "approve-button"} disabled={busy} onClick={() => void setFreePlugActive(plug, !plug.active)}>{plug.active ? "Lock" : "Unlock"}</button> <button className="revoke-button" disabled={busy} onClick={() => void deleteFreePlug(plug)}>Revoke / Delete</button></>}</td></tr>)}</tbody></table>{freePlugs.length === 0 && <div className="empty-state"><strong>No TWEAKS templates</strong></div>}</div>
        </section>}
        {canManageResources && <section className="content-card management-card">
          <div className="card-header"><div><h2>{editingServer ? `Edit server: ${editingServer.name}` : "Add Owner server"}</h2><p>{editingServer ? `Update its ${protocolLabel(editingServer.protocol)} configuration and catalogue name. Existing customer and TWEAKS references stay attached.` : "Create the server labels that Admins and the Owner can assign to customers."}</p></div></div>
          <form className="management-form server-form" onSubmit={(event) => void createServer(event)}>
            <label>Server name<input required maxLength={120} value={serverName} onChange={(event) => setServerName(event.target.value)} placeholder="e.g. MTN PLUG" /></label>
            <label>Protocol<select disabled={!!editingServer} value={protocol} onChange={(event) => setProtocol(event.target.value as Server["protocol"])}><option value="vless">VLESS / V2Ray</option><option value="v2ray/tcp">V2RAY/TCP</option><option value="vless_proxy">TCP/TLS</option><option value="ssh">SSH</option><option value="tls_sni">TLS/SNI Engine</option></select></label>
            {protocol === "vless" || protocol === "v2ray/tcp" ? <>
              <label className="wide-field">{protocol === "vless" ? "V2Ray / Xray configuration JSON" : "V2RAY/TCP full configuration JSON"}<textarea required rows={14} spellCheck={false} value={v2rayJson} onChange={(event) => setV2rayJson(event.target.value)} placeholder={protocol === "v2ray/tcp" ? "Paste the complete V2Ray/Xray JSON, including Trojan WebSocket/TLS and any optional HTTP outbound chain." : "Paste the complete V2Ray/Xray JSON here"} /></label>
              {protocol === "v2ray/tcp" && <p className="inline-note wide-field">V2RAY/TCP passes the full JSON to the bundled Xray engine. Trojan WebSocket/TLS may chain through an HTTP outbound using proxySettings.tag.</p>}
            </> : protocol === "tls_sni" ? <>
              <label>Engine name (optional)<input value={tlsSniConfig.name} onChange={(event) => setTlsSniConfig({ ...tlsSniConfig, name: event.target.value })} /></label>
              <label>Address<input required value={tlsSniConfig.address} onChange={(event) => setTlsSniConfig({ ...tlsSniConfig, address: event.target.value })} placeholder="server.example.com" autoCapitalize="none" autoCorrect="off" spellCheck={false} /></label>
              <label>Port<input required type="number" min="1" max="65535" value={tlsSniConfig.port} onChange={(event) => setTlsSniConfig({ ...tlsSniConfig, port: event.target.value })} /></label>
              <label>Host<input value={tlsSniConfig.host} onChange={(event) => setTlsSniConfig({ ...tlsSniConfig, host: event.target.value })} placeholder="Optional host" autoCapitalize="none" autoCorrect="off" /></label>
              <label>SNI hostname<input required value={tlsSniConfig.sni} onChange={(event) => setTlsSniConfig({ ...tlsSniConfig, sni: event.target.value })} placeholder="tls.example.com" autoCapitalize="none" autoCorrect="off" /></label>
              <label>uTLS profile<select value={tlsSniConfig.utls} onChange={(event) => setTlsSniConfig({ ...tlsSniConfig, utls: event.target.value })}>{["Android", "Random", "None (WS)", "Chrome", "Firefox", "Edge", "iOS"].map((profile) => <option key={profile} value={profile}>{profile}</option>)}</select></label>
              <label className="wide-field">WebSocket server URL (optional)<input value={tlsSniConfig.server} onChange={(event) => setTlsSniConfig({ ...tlsSniConfig, server: event.target.value })} placeholder="wss://front.example.com/path" autoCapitalize="none" autoCorrect="off" spellCheck={false} /></label>
              <label className="wide-field">Certificate pin (optional)<input value={tlsSniConfig.pin} onChange={(event) => setTlsSniConfig({ ...tlsSniConfig, pin: event.target.value })} placeholder="64 hexadecimal characters" autoCapitalize="none" spellCheck={false} /></label>
              <label className="wide-field">Token (optional)<input type="password" value={tlsSniConfig.token} onChange={(event) => setTlsSniConfig({ ...tlsSniConfig, token: event.target.value })} autoComplete="new-password" /></label>
              <label className="wide-field">Host headers (one per line)<textarea rows={4} spellCheck={false} value={tlsSniConfig.hostHeadersText} onChange={(event) => setTlsSniConfig({ ...tlsSniConfig, hostHeadersText: event.target.value })} placeholder="Host: front.example.com" /></label>
              <label><input type="checkbox" checked={tlsSniConfig.insecure} onChange={(event) => setTlsSniConfig({ ...tlsSniConfig, insecure: event.target.checked })} /> Allow insecure TLS</label>
              <label><input type="checkbox" checked={tlsSniConfig.pinnedHere} onChange={(event) => setTlsSniConfig({ ...tlsSniConfig, pinnedHere: event.target.checked })} /> Pin is local</label>
              <label><input type="checkbox" checked={tlsSniConfig.ipv6} onChange={(event) => setTlsSniConfig({ ...tlsSniConfig, ipv6: event.target.checked })} /> IPv6</label>
              <p className="inline-note wide-field">Panel storage and assignment delivery support this engine schema. This does not confirm Nexus Lite VPN runtime connectivity; the supplied engine has not yet been integrated into the VPN service.</p>
            </> : protocol === "vless_proxy" ? <>
              <label>Target server (host:port)<input required value={proxyTarget} onChange={(event) => setProxyTarget(event.target.value)} placeholder="target.example.com:443" autoCapitalize="none" autoCorrect="off" /></label>
              <label>UUID<input required value={proxyUuid} onChange={(event) => setProxyUuid(event.target.value)} placeholder="VLESS UUID" autoCapitalize="none" autoCorrect="off" /></label>
              <label>Server name indication<input required value={proxyServerName} onChange={(event) => setProxyServerName(event.target.value)} placeholder="TLS SNI hostname" autoCapitalize="none" autoCorrect="off" /></label>
              <label>Proxy (host:port)<input required value={proxyAddress} onChange={(event) => setProxyAddress(event.target.value)} placeholder="102.132.104.41:8080" autoCapitalize="none" autoCorrect="off" /></label>
              <label className="wide-field">Payload<textarea required rows={7} spellCheck={false} value={proxyPayload} onChange={(event) => setProxyPayload(event.target.value)} /></label>
              <p className="inline-note wide-field">Nexus Lite expands [host_port] and [crlf], sends this HTTP CONNECT request through the proxy, and then opens the configured TLS VLESS connection.</p>
            </> : <>
              <label>SSH host<input required value={sshHost} onChange={(event) => setSshHost(event.target.value)} placeholder="server.example.com" autoCapitalize="none" /></label>
              <label>SSH port<input required type="number" min="1" max="65535" value={sshPort} onChange={(event) => setSshPort(event.target.value)} /></label>
              <label>SSH SNI hostname<input value={sshSniHostname} onChange={(event) => setSshSniHostname(event.target.value)} placeholder="Optional TLS SNI hostname" autoCapitalize="none" autoCorrect="off" spellCheck={false} /></label>
              <label>SSH username<input required value={sshUsername} onChange={(event) => setSshUsername(event.target.value)} autoCapitalize="none" /></label>
              <label>SSH password<input type="password" autoComplete="new-password" value={sshPassword} onChange={(event) => setSshPassword(event.target.value)} /></label>
              <label className="wide-field">SSH private key (optional)<textarea rows={6} spellCheck={false} value={sshPrivateKey} onChange={(event) => setSshPrivateKey(event.target.value)} placeholder="Paste an OpenSSH private key if used instead of a password" /></label>
            </>}
            <button className="primary-button management-submit" type="submit" disabled={busy}>{busy ? "Saving…" : editingServer ? "Save server changes" : "Add server"}</button>
            {editingServer && <button className="refresh-button management-submit" type="button" disabled={busy} onClick={cancelServerEdit}>Cancel edit</button>}
          </form>
          <div className="inline-note">Connection details are encrypted before database storage. Admins see server names and status only.</div>
        </section>}
        <section className="content-card management-card">
          <div className="card-header"><div><h2>{isOwner ? "Owner server catalogue" : "Available servers"}</h2><p>Admins and the Owner can set the display speed label. Only the Owner can send or clear server messages and manage catalogue configuration.</p></div><button className="refresh-button" onClick={() => void load()}><span>↻</span> Refresh</button></div>
          <div className="table-wrap"><table className="management-table"><thead><tr><th>SERVER</th><th>PROTOCOL</th><th>SPEED LABEL</th><th>STATUS</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
            {servers.map((server) => <tr key={server.id}><td><strong>{server.name}</strong>{server.serverMessage && <span className="table-subtext">Owner message set</span>}</td><td>{protocolLabel(server.protocol)}</td><td>{server.speedTier === "SLOW" ? "SLOW 🦥" : "FAST ⚡"}<span className="table-subtext">Display label only</span></td><td><span className={`status-badge ${server.active ? "approved" : "revoked"}`}><i />{server.active ? "Active" : "Disabled"}</span></td><td className="management-actions"><button className="approve-button" disabled={busy || server.speedTier === "FAST"} onClick={() => void setServerSpeedTier(server, "FAST")}>FAST ⚡</button> <button className="approve-button" disabled={busy || server.speedTier === "SLOW"} onClick={() => void setServerSpeedTier(server, "SLOW")}>SLOW 🦥</button> {isOwner && <><button className="approve-button" disabled={busy} onClick={() => beginServerMessage(server)}>{server.serverMessage ? "Edit message" : "Message"}</button> <button className="approve-button" disabled={busy} onClick={() => void beginServerEdit(server)}>Edit config</button> <button className={server.active ? "revoke-button" : "approve-button"} disabled={busy} onClick={() => void setServerActive(server, !server.active)}>{server.active ? "Disable" : "Enable"}</button> <button className="revoke-button" disabled={busy} onClick={() => void deleteServer(server)}>Delete</button></>}</td></tr>)}
          </tbody></table>{servers.length === 0 && <div className="empty-state"><strong>No servers configured</strong><span>{isOwner ? "Add a named VLESS/V2Ray, VLESS Proxy, or SSH server above." : "The Owner has not added any servers yet."}</span></div>}</div>
        </section>
      </>}

      {section === "manager" && isOwner && <section className="manager-dashboard" aria-label="Manager usage limits">
        <div className="manager-hero"><div className="manager-hero-mark">⌁</div><div><div className="overview-section-label">OWNER POLICY · GLOBAL CAPS</div><h2>One control plane. Clear limits.</h2><p>Set a daily, weekly or monthly ceiling. Reaching any configured cap blocks new VPN use until that UTC window resets.</p></div><span className="manager-owner-chip">OWNER ONLY</span></div>
        <form className="manager-form" onSubmit={(event) => void saveManagerLimits(event)}>
          {(["customer", "tweaks"] as const).map((scope) => <fieldset className="manager-scope-card" key={scope}>
            <legend>{scope === "customer" ? "Customer accounts" : "TWEAKS"}</legend>
            <p>{scope === "customer" ? "Each customer’s usage is summed across all servers assigned to that customer. Existing server-specific caps apply independently as well." : "Usage is shared across all users, devices, sessions and servers for each plug. Existing plug-specific caps apply independently as well."}</p>
            <div className="manager-period-grid">{(["daily", "weekly", "monthly"] as const).map((period) => {
              const key = `${scope}${period[0].toUpperCase()}${period.slice(1)}LimitBytes` as ManagerLimitKey;
              return <label className="manager-limit-field" key={key}><span>{period[0].toUpperCase() + period.slice(1)} cap</span><div className="manager-limit-control"><input aria-label={`${scope === "customer" ? "Customer" : "TWEAKS"} ${period} limit`} type="number" min="0" step="any" inputMode="decimal" placeholder="Unlimited" value={managerForm[key].amount} onChange={(event) => setManagerForm((current) => ({ ...current, [key]: { ...current[key], amount: event.target.value } }))} /><select aria-label={`${period} cap unit`} value={managerForm[key].unit} onChange={(event) => setManagerForm((current) => ({ ...current, [key]: { ...current[key], unit: event.target.value as "KB" | "MB" | "GB" | "TB" } }))}><option>KB</option><option>MB</option><option>GB</option><option>TB</option></select></div><small>Blank or 0 = no cap</small></label>;
            })}</div>
          </fieldset>)}
          <div className="manager-submit-row"><p>Windows use UTC: daily resets at 00:00, weekly on Monday at 00:00, monthly on the first day at 00:00. Limits are enforced on reported usage; no historical period usage is backfilled.</p><button className="primary-button" type="submit" disabled={busy}>{busy ? "Saving…" : "Save limits"}</button></div>
        </form>
        <div className="manager-audit-note"><span className="manager-live-dot" />Changes are enforced by the API and recorded in the Owner audit log.{managerUpdatedAt ? <span> Last saved {new Date(managerUpdatedAt).toLocaleString()}.</span> : null}</div>
      </section>}

      {section === "team" && (isOwner || isSuperAdmin) && <>
        <section className="content-card management-card">
          <div className="card-header"><div><h2>Create Admin access</h2><p>Enter the Admin’s name, then generate a secure, random access code. Share it privately; it is shown only once.</p></div></div>
          <form className="management-form invite-form" onSubmit={(event) => void createAdmin(event)}>
            <label>Admin name<input required maxLength={120} value={adminName} onChange={(event) => setAdminName(event.target.value)} placeholder="Enter the Admin’s name" autoComplete="name" /></label>
            <p className="inline-note">The code starts with <strong>NEXUS-</strong>. The system stores only a hash. Generating a replacement immediately invalidates the previous code.</p>
            <button className="primary-button management-submit" type="submit" disabled={busy || !adminName.trim()}>{busy ? "Generating…" : "Generate code"}</button>
          </form>
          {generatedAccessCode && <div className="access-code-reveal" role="status"><div><span>NEW ADMIN ACCESS CODE · {generatedAccessName}</span><code>{generatedAccessCode}</code><small>Copy and share securely. This code will not be shown again after you leave this page.</small></div><button className="secondary-button" type="button" onClick={() => void copyAccessCode()}>Copy code</button></div>}
        </section>
        {isOwner && <section className="content-card management-card">
          <div className="card-header"><div><h2>Create Super Admin account</h2><p>Create a username/password account with its own servers, TWEAKS, and child Admin workspace. They sign in using username and password in either Panel.</p></div></div>
          <form className="management-form invite-form" onSubmit={(event) => void createSuperAdmin(event)}>
            <label>Display name<input required maxLength={120} value={superAdminName} onChange={(event) => setSuperAdminName(event.target.value)} autoComplete="name" /></label>
            <label>Username<input required maxLength={120} autoComplete="username" autoCapitalize="none" value={superAdminUsername} onChange={(event) => setSuperAdminUsername(event.target.value)} /></label>
            <label>Password<input required type="password" minLength={12} autoComplete="new-password" value={superAdminPassword} onChange={(event) => setSuperAdminPassword(event.target.value)} /></label>
            <p className="inline-note">Password must be at least 12 characters. Usernames are unique regardless of letter case. The password is cleared after submission and never shown in the account list.</p>
            <button className="primary-button management-submit" type="submit" disabled={busy || !superAdminName.trim() || !superAdminUsername.trim() || superAdminPassword.length < 12}>{busy ? "Creating…" : "Create Super Admin"}</button>
          </form>
        </section>}
        <section className="content-card management-card">
          <div className="card-header"><div><h2>{isOwner ? "Owner, Super Admin and Admin accounts" : "Child Admin accounts"}</h2><p>Disable and re-enable access without deleting records. Re-enabling an Admin generates a fresh one-time code; deleting a sign-in account remains a separate action.</p></div></div>
          <div className="table-wrap"><table className="management-table"><thead><tr><th>ACCOUNT</th><th>ROLE</th><th>LOGIN METHOD</th><th>STATUS</th><th>SERVERS</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
            {accounts.map((account) => {
              const active = account.credentialActive && account.accountActive;
              const inconsistent = account.credentialActive !== account.accountActive;
              return <tr key={account.userId}>
                <td><strong>{account.role === "admin" && (isOwner || isSuperAdmin) ? <button type="button" className="account-workspace-link" onClick={() => { setSelectedAdmin(account); onNavigate("customers"); }}>{account.username} · Manage customers</button> : account.username}</strong></td>
                <td><span className={`role-chip ${account.role}`}>{account.role.toUpperCase()}</span></td>
                <td>{account.codeLogin ? "NEXUS access code" : "Username + password"}</td>
                <td><span className={`status-badge ${active ? "approved" : inconsistent ? "pending" : "revoked"}`}><i />{active ? "Active" : inconsistent ? "Needs review" : "Disabled"}</span></td>
                <td>{account.role === "admin" ? `${account.serverIds?.length ?? 0} assigned` : "—"}</td>
                <td className="management-actions">
                  {isOwner && account.role === "admin" && <button className="approve-button" disabled={busy} onClick={() => beginAdminServerAccess(account)}>Servers</button>}
                  {account.role === "admin" && active && <button className="approve-button" disabled={busy} onClick={() => void rotateAdminCode(account)}>Rotate code</button>}
                  {(account.role === "admin" || isOwner && account.role === "super_admin") && <button className={active ? "revoke-button" : "approve-button"} disabled={busy} onClick={() => void setAdminAccess(account, !active)}>{active ? "Disable access" : "Enable access"}</button>}
                  {isOwner && account.role === "super_admin" && <button className="revoke-button" disabled={busy} onClick={() => void deleteAdmin(account)}>Delete</button>}
                  {account.role === "admin" && !active && <button className="revoke-button" disabled={busy} onClick={() => void deleteAdmin(account)}>Delete</button>}
                </td>
              </tr>;
            })}
          </tbody></table>{accounts.length === 0 && <div className="empty-state"><strong>No accounts found</strong><span>The Owner login is provisioned when the protected bootstrap secret is available.</span></div>}</div>
        </section>
      </>}
    </>}
    {serverAccessAdmin && isOwner && <div className="customer-edit-overlay"><section className="customer-edit-dialog" role="dialog" aria-modal="true" aria-labelledby="admin-server-access-title"><div className="card-header"><div><h2 id="admin-server-access-title">Server access · {serverAccessAdmin.username}</h2><p>Only selected servers appear in this Admin’s catalogue and customer assignments. Clearing all selections disables server use for this Admin.</p></div><button type="button" className="refresh-button" onClick={() => setServerAccessAdmin(null)}>Close</button></div><form className="management-form customer-edit-form" onSubmit={(event) => void saveAdminServerAccess(event)}><fieldset className="server-access-field wide-field"><legend>Allowed servers</legend><div className="server-access-options">{servers.filter((server) => server.active).map((server) => <label className="server-access-option" key={server.id}><input type="checkbox" checked={adminServerSelection.includes(server.id)} onChange={(event) => setAdminServerSelection((current) => event.target.checked ? [...current, server.id] : current.filter((id) => id !== server.id))}/><span><strong>{server.name}</strong><small>{protocolLabel(server.protocol)}</small></span></label>)}</div></fieldset><div className="customer-edit-actions"><button type="button" className="secondary-button" onClick={() => setServerAccessAdmin(null)}>Cancel</button><button type="submit" className="primary-button" disabled={busy}>{busy ? "Saving…" : "Save server access"}</button></div></form></section></div>}
    {broadcastDialogOpen && <div className="customer-edit-overlay">
      <section className="customer-edit-dialog" role="dialog" aria-modal="true" aria-labelledby="broadcast-message-title">
        <div className="card-header"><div><h2 id="broadcast-message-title">Message users</h2><p>Choose the audience for this broadcast. Customer accounts must be active; TWEAKS messages are shown to apps using active shared TWEAKS. Anonymous TWEAKS user counts may not be known.</p></div><button type="button" className="refresh-button" onClick={() => setBroadcastDialogOpen(false)} aria-label="Close broadcast message dialog">Close</button></div>
        <form className="management-form customer-edit-form" onSubmit={(event) => void sendBroadcastMessage(event)}>
          <label className="wide-field">Audience<select value={broadcastAudience} onChange={(event) => setBroadcastAudience(event.target.value as BroadcastAudience)}><option value="customers">Active customer accounts in this workspace</option>{isOwner && <><option value="free_plugs">Apps using active shared TWEAKS</option><option value="all">Customers and TWEAKS in this workspace</option><option value="all_users">All active customers across every workspace + TWEAKS</option></>}</select></label>
          <label className="wide-field">Message<textarea required autoFocus rows={5} maxLength={1000} value={broadcastMessage} onChange={(event) => setBroadcastMessage(event.target.value)} placeholder="Write a broadcast message" /></label>
          {error && <div className="alert alert-error wide-field" role="alert">{error}</div>}
          <div className="customer-edit-actions"><button type="button" className="secondary-button" onClick={() => setBroadcastDialogOpen(false)}>Cancel</button><button type="submit" className="primary-button management-submit" disabled={busy || !broadcastMessage.trim()}>{busy ? "Sending…" : "Send broadcast"}</button></div>
        </form>
      </section>
    </div>}
    {isOwner && messageServer && <div className="customer-edit-overlay">
      <section className="customer-edit-dialog" role="dialog" aria-modal="true" aria-labelledby="server-message-title">
        <div className="card-header"><div><h2 id="server-message-title">Server message</h2><p>Shown beneath {messageServer.name} in Nexus Lite. Only the Owner can manage this message.</p></div><button type="button" className="refresh-button" onClick={() => setMessageServer(null)} aria-label="Close server message dialog">Close</button></div>
        <form className="management-form customer-edit-form" onSubmit={(event) => void saveServerMessage(event)}>
          <label className="wide-field">Message<textarea autoFocus rows={5} maxLength={1000} value={serverMessageDraft} onChange={(event) => setServerMessageDraft(event.target.value)} placeholder="Write a message for this server" /></label>
          <p className="inline-note wide-field">Leave the field blank and save to remove the message. The app receives the latest message on its next refresh.</p>
          <div className="customer-edit-actions"><button type="button" className="secondary-button" onClick={() => setMessageServer(null)}>Cancel</button><button type="submit" className="primary-button management-submit" disabled={busy}>{busy ? "Saving…" : serverMessageDraft.trim() ? "Save message" : "Clear message"}</button></div>
        </form>
      </section>
    </div>}
    {messageCustomer && <div className="customer-edit-overlay">
      <section className="customer-edit-dialog" role="dialog" aria-modal="true" aria-labelledby="message-customer-title">
        <div className="card-header"><div><h2 id="message-customer-title">Message customer</h2><p>Send a note to {messageCustomer.name}. It will appear in their app inbox.</p></div><button type="button" className="refresh-button" onClick={() => setMessageCustomer(null)} aria-label="Close message dialog">Close</button></div>
        <form className="management-form customer-edit-form" onSubmit={(event) => void sendCustomerMessage(event)}>
          <label className="wide-field">Message<textarea required autoFocus rows={5} maxLength={1000} value={customerMessage} onChange={(event) => setCustomerMessage(event.target.value)} placeholder="Write a message for the customer" /></label>
          <div className="customer-edit-actions"><button type="button" className="secondary-button" onClick={() => setMessageCustomer(null)}>Cancel</button><button type="submit" className="primary-button management-submit" disabled={busy || !customerMessage.trim()}>{busy ? "Sending…" : "Send message"}</button></div>
        </form>
      </section>
    </div>}
    {editingCustomer && <div className="customer-edit-overlay">
      <section className="customer-edit-dialog" role="dialog" aria-modal="true" aria-labelledby="edit-customer-title">
        <div className="card-header"><div><h2 id="edit-customer-title">Edit customer</h2><p>Update Device ID, note, assigned servers, expiry, or data limit.</p></div><button type="button" className="refresh-button" onClick={() => setEditingCustomer(null)} aria-label="Close edit dialog">Close</button></div>
        <form className="management-form customer-edit-form" onSubmit={(event) => void updateCustomer(event)}>
          <label>Customer name<input required maxLength={191} value={editName} onChange={(event) => setEditName(event.target.value)} /></label>
          <label className="wide-field">Replace Nexus Lite Device ID<input minLength={36} maxLength={36} pattern="[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}" value={editDeviceId} onChange={(event) => setEditDeviceId(event.target.value)} placeholder="Leave blank to keep the current ID" autoCapitalize="none" autoCorrect="off" spellCheck={false} /></label>
          <p className="inline-note wide-field">If no Device ID is linked yet, paste the ID from Settings to activate this customer in the app.</p>
          <fieldset className="server-access-field wide-field"><legend>Servers assigned to this customer</legend><div className="server-access-options">{availableServers.map((server) => <label className="server-access-option" key={server.id}><input type="checkbox" checked={editServerIds.includes(server.id)} onChange={(event) => toggleEditServer(server.id, event.target.checked)} /><span><strong>{server.name}</strong><small>{protocolLabel(server.protocol)} · {server.speedTier === "SLOW" ? "SLOW 🦥" : "FAST ⚡"}</small></span></label>)}</div></fieldset>
          <label className="wide-field">Initial server<select required value={editServerId} onChange={(event) => setEditServerId(event.target.value)}><option value="">Select from assigned servers</option>{availableServers.filter((server) => editServerIds.includes(server.id)).map((server) => <option key={server.id} value={server.id}>{server.name} · {protocolLabel(server.protocol)} · {server.speedTier === "SLOW" ? "SLOW 🦥" : "FAST ⚡"}</option>)}</select></label>
          <label>Expiry date<input required type="date" value={editExpiresAt} onChange={(event) => setEditExpiresAt(event.target.value)} /></label>
          <label>Data limit<input required type="number" min="0.000001" step="0.000001" value={editDataLimitGb} onChange={(event) => setEditDataLimitGb(event.target.value)} /></label><label>Unit<select value={editCustomerDataUnit} onChange={(event) => setEditCustomerDataUnit(event.target.value as "KB" | "MB" | "GB" | "TB")}><option>KB</option><option>MB</option><option>GB</option><option>TB</option></select></label>
          <label className="wide-field">Note shown in Nexus Lite<textarea rows={3} maxLength={1000} value={editNote} onChange={(event) => setEditNote(event.target.value)} placeholder="Optional message beneath the assigned server" /></label>
          <div className="customer-edit-actions"><button type="button" className="secondary-button" onClick={() => setEditingCustomer(null)}>Cancel</button><button type="submit" className="primary-button management-submit" disabled={busy || availableServers.length === 0 || editServerIds.length === 0 || !editServerIds.includes(editServerId)}>{busy ? "Saving…" : "Save changes"}</button></div>
        </form>
      </section>
    </div>}
    {isOwner && editingFreePlug && <div className="customer-edit-overlay">
      <section className="customer-edit-dialog" role="dialog" aria-modal="true" aria-labelledby="edit-free-plug-title">
        <div className="card-header"><div><h2 id="edit-free-plug-title">Edit TWEAKS</h2><p>Change the shared plug template shown to Nexus Lite installs.</p></div><button type="button" className="refresh-button" onClick={() => setEditingFreePlug(null)} aria-label="Close TWEAKS edit dialog">Close</button></div>
        <form className="management-form customer-edit-form" onSubmit={(event) => void updateFreePlug(event)}>
          <label>Plug name<input required maxLength={120} value={editPlugName} onChange={(event) => setEditPlugName(event.target.value)} /></label>
          <fieldset className="server-access-field wide-field"><legend>Servers · selection order is switching order</legend><div className="server-access-options">{editableFreePlugServers.filter((server) => server.protocol === "vless" || server.protocol === "vless_proxy").map((server) => <label className="server-access-option" key={server.id}><input type="checkbox" checked={editPlugServerIds.includes(server.id)} onChange={(event) => setEditPlugServerIds((current) => event.target.checked ? [...current, server.id] : current.filter((id) => id !== server.id))} /><span><strong>{server.name}</strong><small>{protocolLabel(server.protocol)}{server.active ? "" : " · Disabled"}</small></span></label>)}</div></fieldset>
          <label>Days<input required type="number" min="0" max="36500" step="1" value={editPlugDays} onChange={(event) => setEditPlugDays(event.target.value)} /></label>
          <label>Hours (0–23)<input required type="number" min="0" max="23" step="1" value={editPlugHours} onChange={(event) => setEditPlugHours(event.target.value)} /></label>
          <label>Minutes (0–59)<input required type="number" min="0" max="59" step="1" value={editPlugMinutes} onChange={(event) => setEditPlugMinutes(event.target.value)} /></label>
          <label>Seconds (0–59)<input required type="number" min="0" max="59" step="1" value={editPlugSeconds} onChange={(event) => setEditPlugSeconds(event.target.value)} /></label>
          <label>Data limit<input required type="number" min="0.000001" step="0.000001" value={editPlugDataGb} onChange={(event) => setEditPlugDataGb(event.target.value)} /></label><label>Unit<select value={editPlugDataUnit} onChange={(event) => setEditPlugDataUnit(event.target.value as "KB" | "MB" | "GB" | "TB")}><option>KB</option><option>MB</option><option>GB</option><option>TB</option></select></label>
          <label>Speed label<select value={editPlugSpeedTier} onChange={(event) => setEditPlugSpeedTier(event.target.value as "FAST" | "SLOW")}><option value="FAST">FAST ⚡</option><option value="SLOW">SLOW 🦥</option></select></label>
          <label className="wide-field">Note<textarea rows={3} maxLength={1000} value={editPlugNote} onChange={(event) => setEditPlugNote(event.target.value)} placeholder="Optional note shown with this plug" /></label>
          <p className="inline-note wide-field">Zero duration components add no time; the total must be at least one second. The speed label does not cap or guarantee bandwidth. If the current server has been disabled, you can still edit the plug or choose another enabled VLESS server.</p>
          <div className="customer-edit-actions"><button type="button" className="secondary-button" onClick={() => setEditingFreePlug(null)}>Cancel</button><button type="submit" className="primary-button management-submit" disabled={busy || !editableFreePlugServers.some((server) => server.id === editPlugServerId && (server.active || server.id === editingFreePlug.serverId))}>{busy ? "Saving…" : "Save changes"}</button></div>
        </form>
      </section>
    </div>}
    {allowanceTarget && <div className="customer-edit-overlay"><section className="customer-edit-dialog" role="dialog" aria-modal="true" aria-labelledby="allowance-title"><div className="card-header"><div><h2 id="allowance-title">Adjust {allowanceTarget.kind === "customer" ? "customer" : "TWEAKS"} allowance</h2><p>{allowanceTarget.item.name} · add or reduce time and data.</p></div><button type="button" className="refresh-button" onClick={() => setAllowanceTarget(null)}>Close</button></div><form className="management-form customer-edit-form" onSubmit={(event) => void applyAllowanceAdjustment(event)}><label>Days to add / reduce<input type="number" step="1" min="-36500" max="36500" value={adjustDays} onChange={(event) => setAdjustDays(event.target.value)} /></label><label>Data action<select value={adjustDirection} onChange={(event) => setAdjustDirection(event.target.value as "add" | "reduce")}><option value="add">Add</option><option value="reduce">Reduce</option></select></label><label>Data amount<input required type="number" min="0" step="0.000001" value={adjustDataAmount} onChange={(event) => setAdjustDataAmount(event.target.value)} /></label><label>Unit<select value={adjustDataUnit} onChange={(event) => setAdjustDataUnit(event.target.value as "KB" | "MB" | "GB" | "TB")}><option>KB</option><option>MB</option><option>GB</option><option>TB</option></select></label>{error && <div className="alert alert-error wide-field" role="alert">{error}</div>}<div className="customer-edit-actions"><button type="button" className="secondary-button" onClick={() => setAllowanceTarget(null)}>Cancel</button><button type="submit" className="primary-button management-submit" disabled={busy}>{busy ? "Saving…" : "Apply adjustment"}</button></div></form></section></div>}
    {panelDialog && <div className="customer-edit-overlay panel-dialog-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) resolvePanelDialog(null); }} onKeyDown={(event) => { if (event.key === "Escape") resolvePanelDialog(null); }}>
      <section className="customer-edit-dialog panel-action-dialog" role="dialog" aria-modal="true" aria-labelledby="panel-dialog-title" aria-describedby="panel-dialog-message">
        <header className="panel-dialog-header"><span className="eyebrow">NEXUS PANEL</span><h2 id="panel-dialog-title">{panelDialog.title}</h2><p id="panel-dialog-message">{panelDialog.message}</p></header>
        <form className="panel-dialog-form" onSubmit={(event) => { event.preventDefault(); resolvePanelDialog(panelDialog.kind === "input" ? panelDialogValue : "confirmed"); }}>
          {panelDialog.kind === "input" && <label>{panelDialog.inputLabel}<input autoFocus type="number" inputMode="numeric" min="1" max="3650" step="1" required value={panelDialogValue} onChange={(event) => setPanelDialogValue(event.target.value)} /></label>}
          <div className="customer-edit-actions"><button type="button" className="secondary-button" onClick={() => resolvePanelDialog(null)}>Cancel</button><button type="submit" className="primary-button">{panelDialog.confirmLabel}</button></div>
        </form>
      </section>
    </div>}
  </div>;
}
