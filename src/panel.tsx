import {
  Button as Button11,
  Callout as Callout5,
  plugin as plugin3,
  read as read12,
  Row as Row11,
  Spinner as Spinner5,
  Stack as Stack11,
  Tab as Tab2,
  Tabs as Tabs2,
  Text as Text9
} from "orca";

import {
  atom as atom5,
  Badge as Badge5,
  Box as Box6,
  Button as Button9,
  Callout as Callout3,
  CodeView as CodeView3,
  Collapsible as Collapsible3,
  Heading,
  IconButton as IconButton3,
  Input as Input7,
  List as List3,
  ListItem as ListItem3,
  read as read10,
  RelativeTime as RelativeTime2,
  Row as Row9,
  Select as Select7,
  set as set10,
  Stack as Stack9,
  Switch as Switch3,
  Text as Text7
} from "orca";

var agentNames = {
  codex: "Codex",
  antigravity: "Antigravity",
  cursor: "Cursor",
  pi: "Pi",
  dsh: "DSH",
  opencode: "OpenCode",
  claude: "Claude",
  gemini: "Gemini",
  kimi: "Kimi",
  kiro: "Kiro"
};
var providerIds = Object.keys(agentNames);
var usagePeriods = [
  { value: "today", label: "今日" },
  { value: "yesterday", label: "昨日" },
  { value: "week", label: "本周" },
  { value: "seven", label: "7日" },
  { value: "month", label: "本月" }
];
function reducesModels(before, after) {
  return providerIds.some((id) => {
    const old = before.access[id];
    const next = after.access[id];
    return next !== "*" && (old === "*" || old?.some((m) => !next?.includes(m)));
  }) || !!before.relays?.some((id) => !after.relays?.includes(id));
}

function millions(n) {
  const units = Math.round(n / 1e4);
  return n > 0 && !units ? "< 0.01M" : (units / 100).toFixed(2) + "M";
}
function percent(n) {
  return (Number.isInteger(n) ? String(n) : (Math.round(n * 100) / 100).toFixed(2)) + "%";
}
function tokens(s) {
  if (!s.reported) return "Token 未知";
  return (s.reported < s.turns ? "已知 " : "") + millions(s.tokens) + " Token";
}
function tokenParts(s) {
  const parts2 = [];
  const missing = s.tokens - s.input - s.output;
  if (missing === s.tokens) return parts2;
  const unsplit = s.input - s.uncached - s.cached;
  if (unsplit > 0 && unsplit === s.input) {
    parts2.push(["输入（含缓存）", millions(s.input)], ["缓存命中", "未知"]);
  } else if (s.input || !missing) {
    parts2.push(["未命中输入", millions(s.uncached)], ["缓存命中", millions(s.cached)]);
    if (unsplit > 0) parts2.push(["缓存未知的输入", millions(unsplit)]);
  }
  if (s.output || !missing) parts2.push(["输出", millions(s.output)]);
  if (missing > 0) parts2.push(["未拆分", millions(missing)]);
  return parts2;
}
function usd(nanoUsd) {
  const cents = Math.round(nanoUsd / 1e7);
  return nanoUsd > 0 && !cents ? "< $0.01" : "$" + (cents / 100).toFixed(2);
}
function priceLabel(s) {
  if (!s.priced) return "未估价";
  return usd(s.nanoUsd);
}
function partialEstimate(s) {
  return s.priced < s.tokens || s.reported < s.turns;
}
function usagePrice(s, missing = false) {
  if (!s.priced) return "未估价";
  return (missing || partialEstimate(s) ? "部分估价 " : "估价 ") + priceLabel(s);
}
function groupToday(members) {
  const total = { turns: 0, reported: 0, tokens: 0, priced: 0, nanoUsd: 0 };
  let missing = false;
  for (const member of members) {
    const today = member.usage?.today;
    if (!today) {
      missing = true;
      continue;
    }
    total.turns += today.turns;
    total.reported += today.reported;
    total.tokens += today.tokens;
    total.priced += today.priced;
    total.nanoUsd += today.nanoUsd;
  }
  if (!total.turns) return { tokens: missing ? "今日用量未知" : "今日未使用", price: "" };
  const counted = missing && total.reported === total.turns ? "已知 " : "";
  return {
    tokens: "今日合计 " + counted + tokens(total),
    price: usagePrice(total, missing)
  };
}
function estimate(s) {
  if (!s.priced) return s.reported ? "未估价" : "";
  return "API 估算 " + priceLabel(s) + (partialEstimate(s) ? "（仅计 " + millions(s.priced) + "）" : "");
}

import {
  atom as atom3,
  Badge as Badge3,
  Box as Box4,
  Button as Button6,
  Checkbox,
  Collapsible,
  Input as Input5,
  Progress as Progress3,
  RadioGroup,
  read as read7,
  Row as Row6,
  Select as Select4,
  Separator,
  set as set7,
  Stack as Stack6,
  Switch,
  Tab,
  Tabs,
  Text as Text5
} from "orca";

import { Button as Button2, Input as Input2, read as read3, Row as Row2, set as set3, Stack as Stack2 } from "orca";

import {
  Box,
  Button,
  Callout,
  Code,
  CodeView,
  IconButton,
  Input,
  List,
  ListItem,
  Progress,
  read as read2,
  Row,
  set as set2,
  Spinner,
  Stack,
  Text
} from "orca";

import { atom, plugin, read, set } from "orca";
var poolAgents = ["codex", "cursor", "pi"];
var current = atom(null);
var failure = atom("");
var waiting = atom(false);
var revoking = atom(false);
var page = atom("work");
var view = atom({ at: "home" });
var openedHelp = atom("");
var runtimeDetail = atom(null);
var confirm = atom("");
var sessionAccessKey = (id) => "session/" + id;
var invitation = atom("");
var deviceName = atom(null);
var myName = atom(null);
var address = atom("");
var listenDraft = atom("");
var inviteDraft = atom("");
var port = atom(null);
var resume = atom(null);
var listening = atom(false);
var revealed = atom("");
var access = atom(null);
var groupName = atom(null);
var groupSource = atom("");
var membership = atom(null);
var pairingGroups = atom([]);
var limit = atom(null);
var usageExpanded = atom(false);
var usage = atom(null);
var pool = atom(null);
var aliasDraft = atom(null);
var addingCenter = atom(false);
var workMore = atom(false);
var workUsage = atom(false);
var idleExpanded = atom(false);
var relays = atom(null);
var busy = () => !!read(waiting);
var readingModels = (agent) => read(waiting) === agent;
var locked = () => busy() || read(revoking);
var installing = (s) => s.updates.status === "installing";
var same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function poolOf(s, agent) {
  return agent === "codex" ? s.host.codexPool : s.host.profilePools[agent];
}
function pooled(s) {
  return poolAgents.filter((id) => (poolOf(s, id).accounts?.length ?? 0) > 1);
}
function centersOf(s) {
  if (s.centers?.length) return s.centers;
  return s.client.saved || s.client.id || s.client.status !== "idle" || !!s.client.host ? [s.client] : [];
}
function selectedCenterId(s) {
  return s.client.id;
}
function draftAccess(s, { id, agent, group }) {
  const owners = group ? s.host.groups : s.host.devices;
  const rule = owners.find((d) => d.id === id)?.access[agent];
  set(access, {
    mode: rule === "*" ? "all" : rule?.length ? "selected" : "off",
    selected: Array.isArray(rule) ? rule : [],
    query: "",
    page: 0
  });
}
function go(next) {
  set(openedHelp, "");
  set(runtimeDetail, null);
  set(view, next);
  set(confirm, "");
  set(revealed, "");
  set(inviteDraft, "");
  set(listenDraft, "");
  set(limit, null);
  set(usageExpanded, false);
  set(usage, null);
  set(pool, null);
  set(aliasDraft, null);
  set(relays, null);
  set(groupName, null);
  set(groupSource, "");
  set(membership, null);
  set(myName, null);
  const s = read(current);
  if (next.at === "access" && s) draftAccess(s, next);
  else set(access, null);
}
function open(next) {
  const keepAccess = read(view).at === "access" && (next === "runtimes" || read(page) === "runtimes" && next === "center");
  set(page, next);
  if (keepAccess) {
    set(openedHelp, "");
    set(confirm, "");
    set(runtimeDetail, null);
  } else go({ at: "home" });
  if (next === "center") return discover();
}
function inspectRuntime(id) {
  set(openedHelp, "");
  set(confirm, "");
  set(revealed, "");
  set(runtimeDetail, id);
  set(page, "runtimes");
}
function reconcile(old, s) {
  const at = read(view);
  if (at.at === "group" || at.at === "access" && at.group) {
    const group = s.host.groups.find((g) => g.id === at.id);
    const before = old?.host.groups.find((g) => g.id === at.id);
    if (!group) go({ at: "home" });
    else {
      if (group.name !== before?.name) set(groupName, null);
      if (at.at === "access" && !same(before?.access[at.agent], group.access[at.agent]))
        draftAccess(s, at);
    }
  } else if (at.at === "device" || at.at === "access") {
    const device = s.host.devices.find((d) => d.id === at.id);
    const before = old?.host.devices.find((d) => d.id === at.id);
    if (!device) go({ at: "home" });
    else {
      if (at.at === "access" && device.groupId) go({ at: "device", id: device.id });
      else if (at.at === "access" && !same(before?.access[at.agent], device.access[at.agent]))
        draftAccess(s, at);
      if (!same(before?.usage?.limit, device.usage?.limit)) set(limit, null);
      if (!device.usage || s.host.usage.settings.mode === "off") set(usageExpanded, false);
    }
  }
  const move = read(membership);
  if (move) {
    const device = s.host.devices.find((d) => d.id === move.id);
    const before = old?.host.devices.find((d) => d.id === move.id);
    if (!device || before?.groupId !== device.groupId || move.groupId && !s.host.groups.some((g) => g.id === move.groupId))
      set(membership, null);
  }
  const source = read(groupSource);
  if (source && !s.host.devices.some((d) => d.id === source && !d.groupId)) set(groupSource, "");
  const choices = read(pairingGroups);
  const valid = choices.filter(
    (c) => s.host.pending.some((p) => p.id === c.id && p.code === c.code) && s.host.groups.some((g) => g.id === c.groupId)
  );
  if (valid.length !== choices.length) set(pairingGroups, valid);
  const relayDraft = read(relays);
  if (relayDraft) {
    const owner = (state) => (at.at === "group" ? state?.host.groups : state?.host.devices)?.find((d) => d.id === relayDraft.id);
    const target = owner(s);
    if (!target || "groupId" in target && target.groupId || !same(owner(old)?.relays, target.relays))
      set(relays, null);
  }
  const alias = read(aliasDraft);
  if (alias?.kind === "device") {
    const device = s.host.devices.find((d) => d.id === alias.id);
    const before = old?.host.devices.find((d) => d.id === alias.id);
    if (!device || !same(before?.alias, device.alias)) set(aliasDraft, null);
  } else if (alias?.kind === "center") {
    const center2 = centersOf(s).find((c) => c.id === alias.id);
    const before = old && centersOf(old).find((c) => c.id === alias.id);
    if (!center2 || !same(before?.alias, center2.alias)) set(aliasDraft, null);
  }
  if (!same(old?.host.usage.settings, s.host.usage.settings)) set(usage, null);
  if (old && old.name !== s.name) {
    set(myName, null);
    const draft = read(deviceName)?.trim();
    if (draft === old.name || draft === s.name) set(deviceName, null);
  }
  const editing = read(pool);
  if (editing) {
    const { enabled, ids } = poolOf(s, editing.agent);
    const before = old && poolOf(old, editing.agent);
    if (!pooled(s).includes(editing.agent) || !same([before?.enabled, before?.ids], [enabled, ids]))
      set(pool, null);
  }
}
function centerKey(s) {
  const list = centersOf(s);
  if (s.client.id) return s.client.id;
  return list.length > 1 ? s.client.host : "";
}
function receive(s, force = false) {
  const old = read(current);
  if (!force && old && s.rev < old.rev) return;
  if (!old && s.client.status !== "online" && (s.host.running || s.host.autoStart && !s.client.saved))
    set(page, "center");
  const before = old ? centersOf(old) : [];
  const now = centersOf(s);
  const switched = !!old && (centerKey(old) !== centerKey(s) || before.length !== now.length || s.client.status === "pending" && old.client.status !== "pending");
  if (!old) {
    if (s.client.status !== "idle" || s.client.saved) set(invitation, "");
  } else if (switched || s.client.status !== old.client.status && (s.client.status === "pending" || s.client.status === "connecting")) {
    set(invitation, "");
    set(addingCenter, false);
  }
  if (old && switched) {
    set(openedHelp, "");
    set(workMore, false);
    set(workUsage, false);
    set(usageExpanded, false);
    const draft = read(aliasDraft);
    if (draft?.kind === "center") set(aliasDraft, null);
  }
  if (!s.cli && read(page) === "runtimes") {
    set(page, s.host.running ? "center" : "work");
    go({ at: "home" });
  }
  if (s.host.pending.length || s.host.invitation !== read(revealed)) set(revealed, "");
  if (old?.host.address !== s.host.address || old?.host.running !== s.host.running) {
    set(address, "");
    set(listenDraft, "");
  }
  if (old?.host.running && !s.host.running) {
    set(resume, null);
    set(membership, null);
    set(groupName, null);
    if (read(view).at === "newGroup") go({ at: "home" });
  }
  if (s.host.pending.length || !same(old?.host.listening, s.host.listening)) set(inviteDraft, "");
  const active = read(confirm);
  const rowId = active.startsWith("forget:") ? active.slice(7) : "";
  const rowBefore = rowId ? before.find((c) => c.id === rowId) : void 0;
  const rowAfter = rowId ? now.find((c) => c.id === rowId) : void 0;
  const bounce = (a, b) => !!a?.saved && !!b?.saved && (a.status === "offline" && b.status === "connecting" || a.status === "connecting" && b.status === "offline");
  if (old && rowId && (!rowAfter || !rowAfter.saved || rowAfter.status !== rowBefore?.status && !bounce(rowBefore, rowAfter)))
    set(confirm, "");
  const retrying = active === "forget" && bounce(old?.client, s.client);
  if (old && active.startsWith("session/")) {
    const id = active.slice("session/".length);
    const before2 = old.sessions.find((x) => x.id === id);
    const after = s.sessions.find((x) => x.id === id);
    if (!after || after.access !== before2?.access || after.fullAccess !== before2?.fullAccess || after.centerId !== before2?.centerId || after.path !== before2?.path || after.approval || installing(s) || after.centerId && !now.some((c) => c.id === after.centerId && c.status === "online"))
      set(confirm, "");
    else if (after.status === "ready" && before2?.status !== "ready") set(idleExpanded, true);
  }
  if (old && (!retrying && !rowId && s.client.status !== old.client.status || s.client.id !== old.client.id || s.host.running !== old.host.running || s.native.grantId !== old.native.grantId || s.workspace?.path !== old.workspace?.path))
    set(confirm, "");
  reconcile(old, s);
  set(current, s);
}
function report(error2) {
  const detail2 = error2 instanceof Error ? error2.message : String(error2);
  set(failure, detail2.slice(0, 800) || "暂时无法连接插件，请刷新重试。");
}
async function discover(ctx) {
  const active = () => !ctx?.signal.aborted && read(page) === "center";
  try {
    const s = await plugin.request("bridge.discoverPools");
    if (active()) receive(s);
  } catch (error2) {
    if (active()) report(error2);
  }
}
async function act(action) {
  const revoke = (action.type === "setFullAccess" || action.type === "setSessionAccess") && !action.fullAccess;
  if (read(revoking) || !revoke && read(waiting)) return false;
  if (revoke) set(revoking, true);
  else set(waiting, action.type === "hostModels" ? action.agent : true);
  set(failure, "");
  set(confirm, "");
  try {
    const before = read(current);
    const s = await plugin.request("bridge.act", action);
    receive(s, action.type === "refresh" && before === read(current));
    if (!s.error && action.type === "invite" && s.host.invitation) set(revealed, s.host.invitation);
    return !s.error;
  } catch (error2) {
    report(error2);
    return false;
  } finally {
    if (revoke) set(revoking, false);
    else set(waiting, false);
  }
}
async function refresh() {
  await act({ type: "refresh" });
  if (read(page) === "center") await discover();
}

function note(text, tone) {
  return <Text size="xs" muted={!tone} tone={tone}>
      {text}
    </Text>;
}
function withHelp(label, text, content2) {
  const expanded = read2(openedHelp) === label;
  return <Stack gap="xs">
      <Box direction="row" align="center" gap="xs">
        <Box grow minWidth={0}>
          {content2}
        </Box>
        <IconButton
    icon={expanded ? "close" : "info"}
    label={label + "说明"}
    tooltip={expanded ? "收起说明" : text}
    size="sm"
    variant="ghost"
    onPress={() => set2(openedHelp, expanded ? "" : label)}
  />
      </Box>
      {expanded && note(text)}
    </Stack>;
}
function refreshButton() {
  return <IconButton
    icon="refresh"
    label="刷新状态"
    size="sm"
    variant="ghost"
    disabled={busy()}
    onPress={refresh}
  />;
}
function back(title2, to, extra) {
  return <Row justify="between" gap="xs">
      <Row gap="xs">
        <Button size="sm" variant="ghost" onPress={() => go(to)}>
          ‹ 返回
        </Button>
        <Text weight="semibold" truncate>
          {title2}
        </Text>
      </Row>
      {extra}
    </Row>;
}
function entry(key, title2, onPress, aside, description) {
  return <Box key={key} direction="row" align="center" gap="xs">
      <Box grow minWidth={0}>
        <List label={title2}>
          <ListItem title={title2} description={description || void 0} onPress={onPress} />
        </List>
      </Box>
      {aside}
    </Box>;
}
var localName = (s) => read2(deviceName) ?? s.name;
function nameInput(s, edited) {
  return <Input
    label="本机名称"
    maxLength={40}
    value={localName(s)}
    disabled={busy()}
    onChange={(v) => {
      set2(deviceName, v);
      edited?.();
    }}
  />;
}
function confirming(key, title2, impact, run) {
  if (read2(confirm) !== key) return null;
  return <Callout tone="warning" title={title2 + "？"}>
      <Stack gap="xs">
        <Text size="sm">{impact}</Text>
        <Row gap="xs">
          <Button size="sm" variant="solid" tone="danger" disabled={busy()} onPress={run}>
            {"确认" + title2}
          </Button>
          <Button size="sm" variant="ghost" onPress={() => set2(confirm, "")}>
            取消
          </Button>
        </Row>
      </Stack>
    </Callout>;
}
function guarded(key, title2, impact, action, { beside, after } = {}) {
  return confirming(key, title2, impact, async () => {
    if (await act(action)) after?.();
  }) ?? <Row justify={beside ? "between" : "start"} gap="xs">
        {beside}
        <Button size="sm" variant="ghost" disabled={locked()} onPress={() => set2(confirm, key)}>
          {title2}
        </Button>
      </Row>;
}
function size(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(2) + " KiB";
  return (bytes / (1024 * 1024)).toFixed(2) + " MiB";
}
var runtimeNote = "仅 Codex 及沙箱命令依赖 Codex CLI。配对、启动中心和其他服务不受影响。";
function preparation(s) {
  const { status: status2, received, total, message } = s.runtime;
  if (status2 === "ready" || status2 === "idle") return null;
  if (status2 === "error")
    return <Callout tone="danger" title="Codex CLI 准备失败" icon="error">
        <Stack gap="xs">
          <Text size="sm">{message.slice(0, 800) || "请检查网络连接后重试。"}</Text>
          {withHelp(
      "Codex CLI",
      runtimeNote,
      <Row>
              <Button size="sm" disabled={busy()} onPress={() => act({ type: "retryRuntime" })}>
                重试
              </Button>
            </Row>
    )}
        </Stack>
      </Callout>;
  if (status2 !== "downloading")
    return withHelp(
      "Codex CLI",
      runtimeNote,
      <Spinner
        label={message || (status2 === "verifying" ? "正在校验 Codex CLI" : "正在检查 Codex CLI")}
      />
    );
  const known = total > 0;
  return withHelp(
    "Codex CLI",
    runtimeNote,
    <Stack gap="xs">
      <Progress
      label="正在下载 Codex CLI"
      value={known ? Math.min(100, Math.floor(received / total * 100)) : void 0}
    />
      {note("已下载 " + size(received) + (known ? " / " + size(total) : ""))}
    </Stack>
  );
}
function parts(text) {
  const out = [];
  while (text.length > 4e3) {
    const nl = text.lastIndexOf("\n", 3999);
    const cut = nl > 2500 ? nl + 1 : /[\ud800-\udbff]/.test(text[3999]) ? 3999 : 4e3;
    out.push(text.slice(0, cut));
    text = text.slice(cut);
  }
  return [...out, text];
}
var approvals = (s) => s.sessions.map((session2) => approval(s, session2));
function approval(s, { approval: a, project, center: center2, centerId, access: access2 }) {
  if (!a) return null;
  const edit = a.kind === "edit";
  const safe = !!a.command.trim() && !!a.cwd.trim() && !/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(
    a.command.replace(/\r\n/g, "\n") + a.cwd
  );
  const online = centerId ? s.centers.some((c) => c.id === centerId && c.status === "online") : s.client.status === "online";
  const answer = (accept) => act({ type: "approve", id: a.id, accept });
  const escalate = () => act({ type: "approve", id: a.id, accept: true, scope: "session" });
  return <Callout
    key={a.id}
    tone="warning"
    title={edit ? "允许修改本机文件？" : "允许在本机执行此命令？"}
    icon={edit ? "edit" : "terminal"}
  >
      <Stack gap="sm">
        {parts(a.command).map((code, i) => <CodeView key={i} code={code} wrap maxHeight="none" />)}
        <Text size="xs">
          {center2 && center2 + " · "}
          {project} · 目录 <Code>{a.cwd}</Code>
        </Text>
        {a.reason && <Text size="sm">{a.reason.slice(0, 2e3)}</Text>}
        {!safe ? note("内容或路径为空，或包含不可见字符，只能拒绝。", "danger") : note(edit ? "超时自动拒绝。" : "输出会发往中心。超时自动拒绝。")}
        {access2 === "relay" && note("中转模型始终逐次审批，不能开启本会话完全访问。")}
        {access2 === "ask" && note(
    "选择「本会话完全访问」会立即批准本次操作，允许以你的身份执行命令、改动项目外的文件和联网，不再询问。关闭或断开后失效。",
    "warning"
  )}
        <Row gap="xs">
          <Button
    variant="solid"
    tone="accent"
    size="sm"
    disabled={!safe || !online || busy()}
    onPress={() => answer(true)}
  >
            仅允许这一次
          </Button>
          {access2 === "ask" && <Button variant="outline" size="sm" disabled={!safe || !online || busy()} onPress={escalate}>
              本会话完全访问
            </Button>}
          <Button variant="outline" size="sm" disabled={busy()} onPress={() => answer(false)}>
            拒绝
          </Button>
        </Row>
      </Stack>
    </Callout>;
}

function aliasField({
  kind,
  id,
  current: current2,
  original,
  label = "备注名"
}) {
  const draft = read3(aliasDraft);
  const editing = draft?.kind === kind && draft.id === id;
  const value = editing ? draft.value : current2 ?? "";
  const saved = (current2 ?? "").trim();
  const trimmed = value.trim();
  const dirty = trimmed !== saved;
  const tooLong = trimmed.length > 40;
  const save = async () => {
    if (!dirty || tooLong || busy()) return;
    const ok = await act(
      kind === "center" ? { type: "renameCenter", id, alias: trimmed } : { type: "renameDevice", id, alias: trimmed }
    );
    if (ok) set3(aliasDraft, null);
  };
  return <Stack2 gap="xs">
      {withHelp(
    "备注",
    "备注只在本机显示。最多 40 个字，留空保存即清除。",
    <Input2
      label={label}
      labelHidden
      maxLength={40}
      placeholder={original}
      value={value}
      disabled={busy()}
      onChange={(next) => set3(aliasDraft, { kind, id, value: next })}
      onSubmit={save}
    />
  )}
      {tooLong && note("备注名最长 40 个字。", "danger")}
      {dirty && <Row2 gap="xs">
          <Button2 size="sm" variant="solid" tone="accent" disabled={busy() || tooLong} onPress={save}>
            保存备注
          </Button2>
          <Button2 size="sm" variant="ghost" disabled={busy()} onPress={() => set3(aliasDraft, null)}>
            取消
          </Button2>
        </Row2>}
    </Stack2>;
}

import {
  atom as atom2,
  Badge,
  Box as Box2,
  Button as Button3,
  Callout as Callout2,
  Card,
  EmptyState,
  IconButton as IconButton2,
  Input as Input3,
  KeyValue,
  List as List2,
  ListItem as ListItem2,
  plugin as plugin2,
  read as read4,
  Row as Row3,
  Select,
  set as set4,
  Spinner as Spinner2,
  Stack as Stack3,
  Text as Text2
} from "orca";

var reasons = {
  file_not_found: "文件不存在",
  permission_denied: "访问被拒绝",
  invalid_file: "文件类型或内容不支持",
  preview_limit: "超过逐次审批的编辑范围",
  conflict: "状态冲突",
  rejected: "操作被拒绝",
  cancelled: "操作已取消",
  invalid_request: "参数无效",
  failed: "操作失败",
  invalid_id: "工具编号为空或无效",
  duplicate_start: "重复开始",
  duplicate_completion: "重复完成",
  missing_start: "完成前未收到开始事件",
  mismatched_type: "工具类型与开始事件不符",
  invalid_phase: "事件顺序异常",
  pending_calls: "结算时还有未完成的调用",
  duplicate_call: "重复的工具请求",
  missing_receipt: "找不到匹配的回执",
  receipt_mismatch: "回执与上报结果不符",
  pending_receipt: "完成事件早于回执",
  blocked_background: "插件已在本地拒绝后台命令",
  unsupported: "未开放的工具",
  invalid_response: "回执格式无效",
  policy: "策略限制",
  approval_timeout: "审批超时",
  approval_chat: "会话审批",
  approval_panel: "侧栏审批",
  approval_control: "管理命令审批",
  approval_granted: "已授权完全访问，未再询问",
  approval_chat_session: "会话审批并授权本会话",
  approval_chat_project: "会话审批并授权本项目",
  approval_panel_session: "侧栏审批并授权本会话",
  approval_control_session: "管理命令审批并授权本会话",
  command_exit: "命令以非零状态退出",
  command_timeout: "命令执行超时",
  connection_lost: "传输中断",
  retry_blocked: "重试可能重复执行",
  id_mismatch: "调用编号不匹配",
  invalid_query: "交互请求不匹配",
  invalid_result: "结果无效",
  turn_mismatch: "轮次不匹配",
  stale_response: "过期回执",
  unknown_tool: "无法识别的工具",
  executor_error: "执行器返回错误",
  limit_exceeded: "超过调用上限",
  invalid_approval: "审批条件不符合要求",
  malformed_call: "调用格式错误",
  receipt_timeout: "等待工具回执超时"
};
function reasonLabel(reason) {
  if (typeof reason === "string" && Object.hasOwn(reasons, reason)) return reasons[reason];
}

function exitLabel(exit) {
  if (exit === void 0) return;
  const status2 = exit >>> 0;
  return exit >= 2147483648 || status2 >>> 28 === 12 ? "0x" + status2.toString(16).toUpperCase() : String(exit);
}
var phaseNames = {
  requested: "已请求",
  sent: "已发送",
  approval: "待审批",
  approved: "已批准",
  denied: "已拒绝",
  running: "运行中",
  received: "已收到",
  failed: "失败",
  started: "已开始",
  completed: "已完成",
  missing: "缺少回执",
  invalid: "无效",
  timeout: "超时",
  cancelled: "已取消",
  reconnecting: "重连中",
  reconnected: "已重连",
  retrying: "重试中",
  resuming: "恢复中"
};
function phaseLabel(phase) {
  if (typeof phase !== "string" || !Object.hasOwn(phaseNames, phase)) return;
  return phaseNames[phase];
}
function connectionLabel(connection) {
  return phaseLabel(connection);
}
function accessLabel(fullAccess) {
  if (fullAccess === true) return "完全访问";
  if (fullAccess === false) return "逐次审批";
  return;
}
var stepTime = (ms) => typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : 0;
function stepLines(steps) {
  if (!Array.isArray(steps)) return [];
  return steps.filter((step) => !!step && typeof step === "object").map((step, index) => ({ step, index, ms: stepTime(step.ms) })).sort((a, b) => a.ms - b.ms || a.index - b.index).slice(-10).map(({ step }) => stepLine(step));
}
function stepLine(step) {
  const parts2 = ["+" + stepTime(step.ms) + "ms"];
  if (typeof step.seq === "number" && Number.isFinite(step.seq)) {
    const seq = Math.trunc(step.seq);
    parts2.push("序号 " + seq);
  }
  if (typeof step.tool === "string" && step.tool) parts2.push(step.tool);
  const phase = phaseLabel(step.phase);
  if (phase) parts2.push(phase);
  if (reasonLabel(step.reason)) parts2.push(reasonLabel(step.reason));
  if (typeof step.exit === "number" && Number.isFinite(step.exit)) {
    const exit = exitLabel(step.exit);
    if (exit !== void 0) parts2.push("退出码 " + exit);
  }
  return parts2.join(" · ");
}
function stepsText(steps) {
  const lines = stepLines(steps);
  return lines.length ? lines.join("\n  ") : void 0;
}
function summarizeRow(row) {
  const fields = [
    ["诊断编号", row.ref],
    ["时间", new Date(row.at).toISOString()],
    ["端", row.side],
    ["级别", row.level],
    ["错误码", row.code],
    ["阶段", row.stage],
    ["版本", row.version],
    ["服务", row.agent],
    ["模型", row.model],
    ["档位", row.effort],
    ["CLI", row.cli],
    ["模式", row.mode],
    ["耗时", row.elapsed === void 0 ? void 0 : row.elapsed + "ms"],
    ["已交付", row.delivered],
    [row.toolPhase ? "收到回执" : "已确认", row.confirmed],
    ["可继续", row.canContinue],
    ["最后事件", row.last],
    ["工具", row.tool],
    ["执行权限", accessLabel(row.fullAccess)],
    ["工具阶段", phaseLabel(row.toolPhase)],
    ["工具原因", reasonLabel(row.toolReason) ? row.toolReason : void 0],
    [
      "当轮工具序号",
      typeof row.toolSeq === "number" && Number.isFinite(row.toolSeq) ? row.toolSeq : void 0
    ],
    [
      "工具耗时",
      typeof row.toolMs === "number" && Number.isFinite(row.toolMs) ? row.toolMs + "ms" : void 0
    ],
    [
      "工具退出码",
      typeof row.toolExit === "number" && Number.isFinite(row.toolExit) ? exitLabel(row.toolExit) : void 0
    ],
    ["连接", connectionLabel(row.connection)],
    ["过程", stepsText(row.steps)],
    ["停止方", row.stoppedBy],
    ["退出码", exitLabel(row.exit)],
    ["信号", row.signal],
    ["HTTP", row.http],
    ["工作机原版本", row.installed],
    ["目标", row.target],
    ["Windows 内部版本", row.windowsBuild],
    ["运行环境步骤", row.runtimeStep],
    ["运行环境错误", row.runtimeReason],
    ["失败步骤", row.updateStep],
    ["回滚前步骤", row.failedStep],
    ["系统错误码", row.systemCode],
    ["消息", row.message]
  ];
  return fields.filter(([, v]) => v !== void 0 && v !== null && v !== "").map(([k, v]) => k + "  " + String(v)).join("\n");
}
function summarizePage(rows) {
  return ["诊断日志摘要（本页 " + rows.length + " 条）", ...rows.map(summarizeRow)].join("\n\n");
}

var pageSize = 20;
var sinceMs = {
  "1h": 60 * 60 * 1e3,
  "24h": 24 * 60 * 60 * 1e3,
  "7d": 7 * 24 * 60 * 60 * 1e3
};
var freshFilter = (device = "") => ({
  since: "",
  agent: "",
  code: "",
  device,
  ref: "",
  page: 0
});
var diagOpen = atom2(false);
var filter = atom2(freshFilter());
var data = atom2(null);
var loading = atom2(false);
var error = atom2("");
var selected = atom2("");
var notice = atom2("");
var asking = atom2(false);
var clearing = atom2(false);
var sequence = 0;
function queryOf(value, now = Date.now()) {
  const query = {};
  if (value.since && sinceMs[value.since]) query.since = now - sinceMs[value.since];
  if (value.agent && providerIds.includes(value.agent)) query.agent = value.agent;
  if (value.code) query.code = value.code;
  const ref = value.ref.trim();
  if (ref) query.ref = ref;
  if (value.device) query.device = value.device;
  if (value.page > 0) query.offset = value.page * pageSize;
  return query;
}
async function loadDiagnostics(target) {
  const value = target ?? read4(filter);
  const current2 = ++sequence;
  set4(loading, true);
  set4(error, "");
  set4(notice, "");
  try {
    const s = await plugin2.request("bridge.act", { type: "diagnostics", query: queryOf(value) });
    if (current2 !== sequence || !read4(diagOpen)) return;
    if (s.error) {
      set4(error, s.error);
      set4(loading, false);
      return;
    }
    const { diagnostics: ignored, ...snapshot } = s;
    receive(snapshot);
    if (!s.diagnostics) {
      set4(error, "诊断日志暂不可用。");
      set4(loading, false);
      return;
    }
    set4(data, s.diagnostics);
    set4(loading, false);
    const picked = read4(selected);
    if (picked && !s.diagnostics.rows.some((row, index) => keyOf(row, index) === picked))
      set4(selected, "");
  } catch (reason) {
    if (current2 !== sequence || !read4(diagOpen)) return;
    set4(error, "操作未完成，请检查本机诊断存储。");
    set4(loading, false);
  }
}
function openDiagnostics(device) {
  const next = freshFilter(device);
  set4(openedHelp, "");
  set4(diagOpen, true);
  set4(filter, next);
  set4(data, null);
  set4(error, "");
  set4(selected, "");
  set4(notice, "");
  set4(asking, false);
  set4(clearing, false);
  return loadDiagnostics(next);
}
function closeDiagnostics() {
  sequence++;
  set4(openedHelp, "");
  set4(diagOpen, false);
  set4(data, null);
  set4(loading, false);
  set4(error, "");
  set4(selected, "");
  set4(notice, "");
  set4(asking, false);
  set4(clearing, false);
}
function changeFilter(patch) {
  const next = { ...read4(filter), ...patch, page: 0 };
  set4(filter, next);
  set4(data, null);
  set4(error, "");
  set4(selected, "");
  set4(notice, "");
  return loadDiagnostics(next);
}
function changePage(page2) {
  const next = { ...read4(filter), page: page2 };
  set4(filter, next);
  set4(data, null);
  set4(error, "");
  set4(selected, "");
  set4(notice, "");
  return loadDiagnostics(next);
}
async function clearLogs() {
  set4(clearing, true);
  set4(error, "");
  set4(notice, "");
  try {
    const s = await plugin2.request("bridge.act", { type: "clearDiagnostics" });
    if (!read4(diagOpen)) return;
    if (s.error) {
      set4(error, s.error);
      return;
    }
    const { diagnostics: ignored, ...snapshot } = s;
    receive(snapshot);
    set4(asking, false);
    set4(data, null);
    set4(selected, "");
    const next = { ...read4(filter), page: 0 };
    set4(filter, next);
    await loadDiagnostics(next);
  } catch (reason) {
    if (!read4(diagOpen)) return;
    set4(error, "操作未完成，请检查本机诊断存储。");
  } finally {
    set4(clearing, false);
  }
}
async function copy(rows, done) {
  try {
    let copied = false;
    if (globalThis.navigator?.clipboard?.writeText) {
      try {
        await globalThis.navigator.clipboard.writeText(
          rows.length === 1 ? summarizeRow(rows[0]) : summarizePage(rows)
        );
        copied = true;
      } catch {
      }
    }
    if (!copied) {
      const state = await plugin2.request("bridge.act", {
        type: "copyDiagnostics",
        rows: rows.map(({ at, ref, code }) => ({ at, ref, code }))
      });
      if (state.error) throw Error();
    }
    set4(notice, done);
  } catch {
    set4(notice, "复制失败，请重试。");
  }
}
var keyOf = (row, index) => `${row.ref}|${row.at}|${row.code}|${row.stage}|${index}`;
var sideText = (side) => side === "center" ? "中心" : "工作机";
var levelText = (level) => level === "error" ? "错误" : "警告";
function formatTime(at) {
  const d = new Date(at);
  const pad = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
}
function diagnosticsButton(device) {
  return <Row3 justify="end">
      <Button3
    size="sm"
    variant="ghost"
    icon="bug"
    onPress={() => {
      void openDiagnostics(device);
    }}
  >
        诊断日志
      </Button3>
    </Row3>;
}
var any = "all";
function deviceOptions(s, page2, chosen) {
  const known = /* @__PURE__ */ new Map();
  if (!s.host.devices.length)
    for (const d of page2?.devices ?? []) known.set(d.id, d.name || d.id.slice(0, 8));
  for (const d of s.host.devices) if (!known.has(d.id)) known.set(d.id, d.name || d.id.slice(0, 8));
  if (chosen && !known.has(chosen)) known.set(chosen, chosen.slice(0, 8));
  return [
    { value: any, label: "全部设备" },
    ...Array.from(known, ([value, label]) => ({ value, label }))
  ];
}
function detailItems(row) {
  const items = [
    { label: "诊断编号", value: row.ref, code: true },
    { label: "时间", value: formatTime(row.at) },
    { label: "端", value: sideText(row.side) },
    { label: "级别", value: levelText(row.level), tone: row.level === "error" ? "danger" : "warning" },
    { label: "错误码", value: row.code, code: true },
    { label: "阶段", value: row.stage },
    { label: "版本", value: row.version }
  ];
  const add = (label, value, extra) => {
    if (value === void 0 || value === "") return;
    items.push({ label, value, ...extra });
  };
  if (row.device) items.push({ label: "设备编号", value: row.device, code: true });
  if (row.agent) items.push({ label: "服务", value: agentNames[row.agent] ?? row.agent });
  add("模型", row.model);
  add("档位", row.effort);
  add("CLI", row.cli);
  add("模式", row.mode);
  add("耗时", row.elapsed === void 0 ? void 0 : row.elapsed + " ms");
  add("已交付", row.delivered === void 0 ? void 0 : row.delivered ? "是" : "否");
  add(
    row.toolPhase ? "收到回执" : "已确认",
    row.confirmed === void 0 ? void 0 : row.confirmed ? "是" : "否"
  );
  add("可继续", row.canContinue === void 0 ? void 0 : row.canContinue ? "是" : "否");
  add("最后事件", row.last);
  add("工具", row.tool);
  add("执行权限", accessLabel(row.fullAccess));
  add("工具阶段", phaseLabel(row.toolPhase));
  add("工具原因", reasonLabel(row.toolReason));
  add(
    "当轮工具序号",
    typeof row.toolSeq === "number" && Number.isFinite(row.toolSeq) ? row.toolSeq : void 0
  );
  add(
    "工具耗时",
    typeof row.toolMs === "number" && Number.isFinite(row.toolMs) ? row.toolMs + " ms" : void 0
  );
  add(
    "工具退出码",
    typeof row.toolExit === "number" && Number.isFinite(row.toolExit) ? exitLabel(row.toolExit) : void 0
  );
  add("连接", connectionLabel(row.connection));
  add("停止方", row.stoppedBy);
  add("退出码", exitLabel(row.exit));
  add("信号", row.signal);
  add("HTTP", row.http);
  add("工作机原版本", row.installed);
  add("目标", row.target);
  add("Windows 内部版本", row.windowsBuild);
  add("运行环境步骤", row.runtimeStep);
  add("运行环境错误", row.runtimeReason);
  add("失败步骤", row.updateStep);
  add("回滚前步骤", row.failedStep);
  add("系统错误码", row.systemCode);
  return items;
}
function detail(row) {
  const steps = stepLines(row.steps);
  return <Card title="诊断详情">
      <Stack3 gap="sm">
        <KeyValue items={detailItems(row)} />
        {steps.length > 0 && <Stack3 gap="none">
            <Text2 size="xs" muted>
              过程
            </Text2>
            {steps.map((line, index) => <Text2 key={index} size="sm">
                {line}
              </Text2>)}
          </Stack3>}
        <Stack3 gap="none">
          <Text2 size="xs" muted>
            消息
          </Text2>
          <Text2 size="sm">{row.message}</Text2>
        </Stack3>
        <Row3 justify="end">
          <Button3 size="sm" variant="outline" icon="copy" onPress={() => copy([row], "已复制单条摘要")}>
            复制本条摘要
          </Button3>
        </Row3>
      </Stack3>
    </Card>;
}
function rowEntry(row, index, picked) {
  const key = keyOf(row, index);
  const tone = row.level === "error" ? "danger" : "warning";
  const description = formatTime(row.at) + " · " + sideText(row.side) + " · " + row.stage + " · " + row.ref + (row.message ? " · " + row.message : "");
  return <Box2 key={key} direction="row" align="center" gap="xs">
      <Box2 grow minWidth={0}>
        <List2 label={row.code || "诊断"}>
          <ListItem2
    title={row.code || "未知错误"}
    description={description}
    current={picked}
    onPress={() => set4(selected, read4(selected) === key ? "" : key)}
  />
        </List2>
      </Box2>
      <Row3 gap="xs" align="center">
        <Badge tone={tone}>{levelText(row.level)}</Badge>
        <IconButton2
    icon="copy"
    label="复制单条摘要"
    size="sm"
    variant="ghost"
    onPress={() => copy([row], "已复制单条摘要")}
  />
      </Row3>
    </Box2>;
}
function diagnosticsPage(s) {
  const current2 = read4(filter);
  const page2 = read4(data);
  const busy2 = read4(loading);
  const failure2 = read4(error);
  const picked = read4(selected);
  const copied = read4(notice);
  const confirmClear = read4(asking);
  const removing = read4(clearing);
  const rows = page2?.rows ?? [];
  const pages = Math.max(1, Math.ceil((page2?.total ?? 0) / pageSize));
  const index = Math.min(current2.page, pages - 1);
  const pickedRow = rows.find((row, i) => keyOf(row, i) === picked);
  const filtered = !!(current2.since || current2.agent || current2.code || current2.device || current2.ref.trim());
  const codeOptions = [
    { value: any, label: "全部错误码" },
    ...Array.from(/* @__PURE__ */ new Set([...page2?.codes ?? [], ...current2.code ? [current2.code] : []])).map(
      (value) => ({ value, label: value })
    )
  ];
  return <Stack3 gap="sm">
      {withHelp(
    "诊断日志",
    "仅在本机保存，最多 7 天或 10 MiB。不含聊天内容。",
    <Row3 justify="between" gap="xs">
          <Row3 gap="xs">
            <Button3 size="sm" variant="ghost" onPress={closeDiagnostics}>
              ‹ 返回
            </Button3>
            <Text2 weight="semibold" truncate>
              诊断日志
            </Text2>
          </Row3>
          <Button3
      size="sm"
      variant="ghost"
      icon="refresh"
      disabled={busy2}
      onPress={() => loadDiagnostics()}
    >
            刷新
          </Button3>
        </Row3>
  )}
      <Stack3 gap="sm">
        <Select
    label="时间"
    value={current2.since || any}
    options={[
      { value: any, label: "全部时间" },
      { value: "1h", label: "近 1 小时" },
      { value: "24h", label: "近 24 小时" },
      { value: "7d", label: "近 7 天" }
    ]}
    onChange={(since) => changeFilter({ since: since === any ? "" : since })}
  />
        <Select
    label="服务"
    value={current2.agent || any}
    options={[
      { value: any, label: "全部服务" },
      ...providerIds.map((id) => ({ value: id, label: agentNames[id] }))
    ]}
    onChange={(agent) => changeFilter({ agent: agent === any ? "" : agent })}
  />
        <Select
    label="设备"
    value={current2.device || any}
    options={deviceOptions(s, page2, current2.device)}
    onChange={(device) => changeFilter({ device: device === any ? "" : device })}
  />
        <Select
    label="错误码"
    value={current2.code || any}
    options={codeOptions}
    onChange={(code) => changeFilter({ code: code === any ? "" : code })}
  />
        <Input3
    label="诊断编号"
    type="search"
    placeholder="搜索诊断编号"
    maxLength={128}
    value={current2.ref}
    onChange={(ref) => changeFilter({ ref })}
  />
      </Stack3>
      {copied && note(copied)}
      {failure2 && <Callout2 tone="danger" title="读取诊断日志失败" icon="error">
          <Stack3 gap="xs">
            <Text2 size="sm">{failure2.slice(0, 800)}</Text2>
            <Row3>
              <Button3 size="sm" variant="outline" disabled={busy2} onPress={() => loadDiagnostics()}>
                重试
              </Button3>
            </Row3>
          </Stack3>
        </Callout2>}
      {busy2 && <Spinner2 label="正在读取诊断日志" />}
      {page2?.volatile && note("当前日志仅保存在内存中，重启后不保留。", "warning")}
      {!!page2?.dropped && note("已清理 " + page2.dropped + " 条较早日志。")}
      {pickedRow && detail(pickedRow)}
      {page2 && !rows.length && !busy2 && <EmptyState
    title="暂无诊断日志"
    description={filtered ? "当前筛选条件下没有记录。" : "出现错误或警告后会显示在这里。"}
    icon="bug"
  />}
      {rows.length > 0 && <Stack3 gap="xs">
          <Row3 justify="between" gap="xs" wrap>
            <Text2 size="sm" weight="semibold">
              日志 · 共 {page2?.total ?? rows.length} 条
            </Text2>
            <Button3 size="sm" variant="outline" icon="copy" onPress={() => copy(rows, "已复制本页摘要")}>
              复制本页摘要
            </Button3>
          </Row3>
          {rows.map((row, i) => rowEntry(row, i, keyOf(row, i) === picked))}
        </Stack3>}
      {!!page2 && page2.total > pageSize && <Row3 gap="xs" justify="between" align="center">
          <Button3
    size="sm"
    variant="ghost"
    disabled={index <= 0 || busy2}
    onPress={() => changePage(Math.max(0, index - 1))}
  >
            上一页
          </Button3>
          {note(index + 1 + " / " + pages)}
          <Button3
    size="sm"
    variant="ghost"
    disabled={index + 1 >= pages || busy2}
    onPress={() => changePage(index + 1)}
  >
            下一页
          </Button3>
        </Row3>}
      <Stack3 gap="xs">
        {confirmClear ? <Callout2 tone="warning" title="清空诊断日志？">
            <Stack3 gap="xs">
              <Text2 size="sm">清空本机保存的诊断日志，清空后不能恢复。</Text2>
              <Row3 gap="xs">
                <Button3
    size="sm"
    variant="solid"
    tone="danger"
    disabled={removing || busy2}
    onPress={() => clearLogs()}
  >
                  确认清空诊断日志
                </Button3>
                <Button3 size="sm" variant="ghost" disabled={removing} onPress={() => set4(asking, false)}>
                  取消
                </Button3>
              </Row3>
            </Stack3>
          </Callout2> : <Row3 justify="end">
            <Button3
    size="sm"
    variant="ghost"
    icon="delete"
    disabled={removing || busy2 || !page2}
    onPress={() => set4(asking, true)}
  >
              清空日志
            </Button3>
          </Row3>}
      </Stack3>
    </Stack3>;
}

import { Button as Button4, Input as Input4, read as read5, Row as Row4, Select as Select2, set as set5, Stack as Stack4, Text as Text3 } from "orca";
function modelSummary(group) {
  const services = providerIds.filter((agent) => group.access[agent]?.length).map((agent) => {
    const models = group.access[agent];
    return agentNames[agent] + (models === "*" ? " 全部" : " " + models?.length + " 个");
  });
  if (group.relays?.length) services.push("中转 " + group.relays.length + " 个");
  return services.join(" · ") || "尚未开放模型";
}
function groupOptions(s) {
  return [
    { value: "none", label: "未分组 · 单独配置" },
    ...s.host.groups.map((g) => ({ value: g.id, label: g.name }))
  ];
}
function deviceOptions2(s, devices2) {
  return devices2.map((d) => {
    const name = d.alias || d.name;
    const duplicate = devices2.some((other) => other !== d && (other.alias || other.name) === name);
    const group = s.host.groups.find((g) => g.id === d.groupId);
    return {
      value: d.id,
      label: [name, duplicate && d.id.slice(0, 8), group?.name].filter(Boolean).join(" · ")
    };
  });
}
function nameField() {
  return <Input4
    label="分组名称"
    maxLength={40}
    value={read5(groupName) ?? ""}
    disabled={busy()}
    onChange={(value) => set5(groupName, value)}
  />;
}
function newGroupPage(s) {
  const name = read5(groupName)?.trim();
  const available = s.host.devices.filter((d) => !d.groupId);
  const source = available.find((d) => d.id === read5(groupSource));
  return <Stack4 gap="sm">
      {back("新建分组", { at: "home" })}
      {nameField()}
      {available.length > 0 && <Select2
    label="模型配置"
    value={source?.id ?? "empty"}
    disabled={busy()}
    options={[{ value: "empty", label: "从空白开始" }, ...deviceOptions2(s, available)]}
    onChange={(id) => set5(groupSource, id === "empty" ? "" : id)}
  />}
      {source ? note("沿用这台工作机的模型配置，并将它加入分组。" + modelSummary(source)) : note(
    available.length ? "新组默认关闭所有模型。也可以沿用未分组工作机的配置。" : "新组默认关闭所有模型。"
  )}
      <Button4
    tone="accent"
    variant="solid"
    disabled={busy() || !s.host.running || !name}
    onPress={async () => {
      if (!name || !await act({ type: "createGroup", name, ...source && { deviceId: source.id } }))
        return;
      const group = read5(current)?.host.groups.find((g) => g.name === name);
      if (group) go({ at: "group", id: group.id });
    }}
  >
        创建分组
      </Button4>
    </Stack4>;
}
function applyMove(d, target) {
  const tight = target && reducesModels(d, target);
  return <Stack4 gap="xs">
      {note(
    target ? "改用「" + target.name + "」的配置 · " + modelSummary(target) : "退出后保留当前模型，今后单独配置。"
  )}
      {tight && note("收紧权限会断开这台工作机，正在运行的任务会停止。", "warning")}
      <Row4 gap="xs">
        <Button4
    size="sm"
    variant="solid"
    tone={tight ? "danger" : "accent"}
    disabled={busy()}
    onPress={async () => {
      if (await act({ type: "setDeviceGroup", id: d.id, groupId: target?.id ?? null }))
        set5(membership, null);
    }}
  >
          {target ? d.groupId ? "切换分组" : "加入分组" : "退出分组"}
        </Button4>
        <Button4 size="sm" variant="ghost" disabled={busy()} onPress={() => set5(membership, null)}>
          取消
        </Button4>
      </Row4>
    </Stack4>;
}
function deviceMembership(s, d) {
  if (!s.host.groups.length) return null;
  const draft = read5(membership);
  const group = s.host.groups.find((g) => g.id === d.groupId);
  const selected2 = draft?.id === d.id ? draft.groupId : d.groupId;
  return <Stack4 gap="xs">
      <Select2
    label="工作机分组"
    options={groupOptions(s)}
    value={selected2 ?? "none"}
    disabled={!s.host.running || busy()}
    onChange={(value) => set5(membership, { id: d.id, groupId: value === "none" ? null : value })}
  />
      {(selected2 ?? null) !== (d.groupId ?? null) ? applyMove(
    d,
    s.host.groups.find((g) => g.id === selected2)
  ) : group && <Row4 gap="xs" justify="between" wrap>
              {note(modelSummary(group))}
              <Button4 size="sm" variant="ghost" onPress={() => go({ at: "group", id: group.id })}>
                编辑分组模型
              </Button4>
            </Row4>}
    </Stack4>;
}
function groupHeader(s, group) {
  const members = s.host.devices.filter((d) => d.groupId === group.id);
  const available = s.host.devices.filter((d) => d.groupId !== group.id);
  const draft = read5(membership);
  const selected2 = available.find((d) => d.id === draft?.id);
  const name = read5(groupName);
  return <Stack4 gap="xs">
      {back(
    group.name,
    { at: "home" },
    name === null && s.host.running && <Button4 size="sm" variant="ghost" onPress={() => set5(groupName, group.name)}>
            改名
          </Button4>
  )}
      {name !== null && <Stack4 gap="xs">
          {nameField()}
          <Row4 gap="xs">
            <Button4
    size="sm"
    variant="solid"
    tone="accent"
    disabled={busy() || !name.trim() || name.trim() === group.name}
    onPress={async () => {
      if (await act({ type: "renameGroup", id: group.id, name: name.trim() }))
        set5(groupName, null);
    }}
  >
              保存名称
            </Button4>
            <Button4 size="sm" variant="ghost" onPress={() => set5(groupName, null)}>
              取消
            </Button4>
          </Row4>
        </Stack4>}
      <Text3 size="sm" weight="semibold">
        {"组内工作机 · " + members.length + " 台"}
      </Text3>
      {members.length ? note(members.map((d) => d.alias || d.name).join("、")) : note("可以先配置模型，配对时直接选这个组。")}
      {s.host.running && available.length > 0 && <Select2
    label="添加组员"
    labelHidden
    placeholder="选择已配对的工作机…"
    value={selected2?.id ?? ""}
    options={deviceOptions2(s, available)}
    disabled={busy()}
    onChange={(id) => set5(membership, { id, groupId: group.id })}
  />}
      {s.host.running && selected2 && applyMove(selected2, group)}
    </Stack4>;
}
function dissolve(group) {
  return guarded(
    "deleteGroup/" + group.id,
    "解散分组",
    "解散「" + group.name + "」后，组员保留当前模型，改为单独配置。配对和用量不变。",
    { type: "deleteGroup", id: group.id },
    { after: () => go({ at: "home" }) }
  );
}

import {
  Badge as Badge2,
  Box as Box3,
  Button as Button5,
  Progress as Progress2,
  read as read6,
  Row as Row5,
  Select as Select3,
  set as set6,
  Spinner as Spinner3,
  Stack as Stack5,
  Text as Text4
} from "orca";
var names = {
  codex: agentNames.codex,
  antigravity: agentNames.antigravity,
  cursor: agentNames.cursor,
  pi: agentNames.pi,
  dsh: agentNames.dsh,
  opencode: agentNames.opencode,
  claude: agentNames.claude,
  kiro: agentNames.kiro,
  node: "Node.js"
};
var statusLabels = {
  idle: "未检查",
  checking: "检查中",
  downloading: "下载中",
  verifying: "校验中",
  ready: "就绪",
  error: "失败",
  pending: "等待空闲",
  login: "需登录"
};
var statusTones = {
  idle: "neutral",
  checking: "neutral",
  downloading: "neutral",
  verifying: "neutral",
  ready: "success",
  error: "danger",
  pending: "warning",
  login: "warning"
};
var policies = [
  { value: "stable", label: "稳定版" },
  { value: "pinned", label: "固定版本" },
  { value: "beta", label: "测试版" }
];
var working = /* @__PURE__ */ new Set(["checking", "downloading", "verifying", "pending"]);
function versionText(item) {
  const parts2 = [];
  if (item.current) {
    parts2.push(
      item.version && item.version !== item.current ? "当前 v" + item.current + " → 目标 v" + item.version : "v" + item.current
    );
  } else if (item.version) parts2.push((item.manual ? "要求 v" : "目标 v") + item.version);
  else parts2.push("版本未知");
  if (item.source === "system") parts2.push("系统");
  else if (item.source === "managed") parts2.push("托管");
  return parts2.join(" · ");
}
function percentOf(item) {
  if (!item.total || item.total <= 0) return void 0;
  return Math.min(100, Math.floor((item.received ?? 0) / item.total * 100));
}
function runtimeLink(id) {
  return <Button5 size="sm" variant="ghost" icon="wrench" onPress={() => inspectRuntime(id)}>
      {"查看 " + names[id] + " 运行环境"}
    </Button5>;
}
function runtimeItem(item) {
  const name = names[item.id];
  const expanded = read6(runtimeDetail) === item.id;
  const pending = busy();
  const active = working.has(item.status);
  const locked2 = pending || active;
  const run = (op) => act({ type: "cliAction", id: item.id, op });
  const mismatch = !!item.version && !!item.current && item.version !== item.current;
  const install = !item.manual && !active && (item.status !== "ready" && item.status !== "login" || mismatch);
  const status2 = item.status;
  const toggle = () => {
    set6(openedHelp, "");
    set6(runtimeDetail, expanded ? null : item.id);
  };
  const showMessage = status2 === "error" || status2 === "ready" && mismatch;
  return <Stack5 key={item.id} gap="xs">
      {entry(
    item.id,
    name,
    toggle,
    <Badge2 tone={statusTones[status2]}>{statusLabels[status2]}</Badge2>,
    versionText(item)
  )}
      {status2 === "downloading" && <Stack5 gap="xs">
          <Progress2 label={"正在下载 " + name} labelHidden value={percentOf(item)} />
          {item.received !== void 0 && note("已下载 " + size(item.received) + (item.total ? " / " + size(item.total) : ""))}
        </Stack5>}
      {status2 === "error" ? note(item.message.trim() || "请展开程序，检查安装后重试。", "danger") : showMessage && item.message && note(item.message, "warning")}
      {active && !item.manual && <Row5 justify="end">
          <Button5
    size="sm"
    variant="outline"
    icon="stop"
    disabled={pending}
    onPress={() => run("cancel")}
  >
            取消
          </Button5>
        </Row5>}
      {expanded && <Box3 background="muted" padding="sm" radius="sm" gap="xs">
          {item.loginHelp && note(item.loginHelp)}
          {!showMessage && !active && (status2 !== "idle" || item.message === item.login) && item.message && note(item.message)}
          {item.manual ? status2 === "idle" && item.message && item.message !== item.login && withHelp(name + " 安装", item.message, note("需要本机安装")) : withHelp(
    name + " 更新策略",
    "稳定版自动跟进已验证版本。固定版本保留当前版本。测试版还会接收通过兼容检查的测试版本。回滚后自动固定。",
    <Select3
      label={name + " 更新策略"}
      value={item.policy}
      disabled={locked2}
      options={policies}
      onChange={(value) => act({ type: "cliPolicy", id: item.id, policy: value })}
    />
  )}
          <Row5 gap="xs" wrap>
            {install && <Button5
    size="sm"
    variant="outline"
    icon="download"
    disabled={pending}
    onPress={() => run("prepare")}
  >
                {mismatch ? "更新" : "安装"}
              </Button5>}
            {!install && !active && <Button5
    size="sm"
    variant="ghost"
    icon="check"
    disabled={pending}
    onPress={() => run("check")}
  >
                {item.manual ? "检查版本" : "检查修复"}
              </Button5>}
            {!item.manual && item.previous && !active && <Button5 size="sm" variant="ghost" disabled={pending} onPress={() => run("rollback")}>
                回滚到 {item.previous}
              </Button5>}
            {item.login && !active && <Button5 size="sm" variant="ghost" disabled={pending} onPress={() => run("login")}>
                登录引导
              </Button5>}
          </Row5>
        </Box3>}
    </Stack5>;
}
function runtimes(s) {
  const cli = s.cli;
  if (!cli) return null;
  const managed = cli.items.filter((item) => !item.manual);
  const manual = cli.items.filter((item) => item.manual);
  return <Stack5 gap="sm">
      {read6(view).at === "access" && <Row5>
          <Button5 size="sm" variant="ghost" onPress={() => open("center")}>
            ‹ 返回授权
          </Button5>
        </Row5>}
      {withHelp(
    "本机程序",
    "这里管理本机程序。工作机用 Codex 执行沙箱命令，中心按需准备各项服务。点程序名管理版本或查看登录引导。更新只接受与本插件兼容的签名清单，已有任务结束后再切换。",
    <Row5 justify="between" gap="xs" wrap>
          <Text4 size="sm" weight="semibold">
            本机程序
          </Text4>
          <Button5
      size="sm"
      variant="ghost"
      icon="refresh"
      disabled={busy() || cli.checking}
      onPress={() => act({ type: "cliRefresh" })}
    >
            检查兼容更新
          </Button5>
        </Row5>
  )}
      {cli.checking ? <Spinner3 label="正在检查兼容更新" /> : cli.message && note(cli.message)}
      {!cli.items.length && note("没有需要管理的运行环境。")}
      {!!managed.length && <Stack5 gap="xs">{managed.map(runtimeItem)}</Stack5>}
      {!!manual.length && <Stack5 gap="xs">
          {withHelp(
    "手动安装",
    "这些程序需要自行安装。插件可以检查版本和提供登录引导。",
    <Text4 size="sm" weight="semibold">
              手动安装
            </Text4>
  )}
          {manual.map(runtimeItem)}
        </Stack5>}
    </Stack5>;
}

var period = atom3("today");
var needs = {
  codex: "未启用账号分配时，优先使用系统登录。系统未登录时使用 Orca 当前的本机 Codex 账号。",
  antigravity: "中心需登录 Antigravity CLI 1.6.3。",
  cursor: "使用中心自建命令，由脚本控制网络、代理和登录。",
  pi: "自动准备 Pi。请在中心登录。",
  dsh: "使用中心 Comate 的 Zulu 1.8.1。",
  opencode: "自动准备 OpenCode。请在中心登录。",
  claude: "自动准备 Claude Code。请在中心登录。",
  gemini: "中心使用 Gemini API，需 GEMINI_API_KEY。",
  kimi: "中心使用 Moonshot API，需 MOONSHOT_API_KEY。",
  kiro: "中心需登录 Kiro CLI 3.13.0。"
};
function updatePhase(d) {
  const u = d.update;
  if (!u?.version) return "offline";
  return d.online || u.phase === "installing" ? u.phase : "offline";
}
var displayName = (d) => d.alias || d.name;
var originalName = (d) => d.alias && d.alias !== d.name ? d.name : "";
function deviceInfo(s, d) {
  const u = d.update;
  const version = (status2, error2 = false) => <Box4 direction="row" gap="xs" align="center">
      <Box4 grow minWidth={0}>
        {note(
    u?.version ? "工作机插件 v" + u.version + (status2 ? " · " + status2 : "") : "工作机插件版本未知",
    error2 ? "danger" : void 0
  )}
      </Box4>
      <Box4 shrink={false}>{diagnosticsButton(d.id)}</Box4>
    </Box4>;
  if (!u?.version)
    return <Stack6 gap="xs">
        {version("")}
        {d.online && note("请在工作机手动更新插件。", "warning")}
      </Stack6>;
  const phase = updatePhase(d);
  const target = u.target && u.target !== u.version ? u.target : "";
  const allowed = s.host.running && d.online && u.canUpdate && !!target && (phase === "available" || phase === "error");
  const git = u.source === "git";
  const legacy = u.manualFolderOnly && allowed;
  const label = {
    current: "已是最新",
    available: target && "可更新到 " + target,
    disabled: "需从原主中心或工作机本机更新",
    newer: "高于中心版本",
    unavailable: "中心没有可用的更新包",
    requesting: "已请求更新",
    downloading: git ? "正在核对版本" : "下载中 " + percent(u.percent),
    waiting: u.needsSourceChange ? "待旧版工作机处理" : "等待工作机空闲",
    installing: d.online ? git ? "Orca 正在从 GitHub 安装" : "正在安装" : "等待重连",
    error: "更新失败",
    offline: ""
  }[phase];
  return <Stack6 gap="xs">
      {version(allowed ? "" : label, !allowed && phase === "error")}
      {allowed && <Row6 justify="between" gap="xs" wrap>
          {note(label, phase === "error" ? "danger" : void 0)}
          <Button6
    size="sm"
    variant="outline"
    tooltip={"工作机空闲时安装 " + target + "，随后重载插件。"}
    disabled={locked()}
    onPress={() => act({ type: "updateDevice", id: d.id, current: u.version, target })}
  >
            {legacy ? "从中心更新" : phase === "error" ? "重试" : "更新"}
          </Button6>
        </Row6>}
      {legacy && note("0.19.1 文件夹版可直接安装，Git 版需在工作机确认一次。")}
      {phase === "waiting" && u.needsSourceChange && note("请在旧版工作机点「确认切换并安装」，以后由中心传包。", "warning")}
      {phase === "error" && u.failure && <Stack6 gap="xs">
          {note(u.failure.message, "danger")}
          {note([u.failure.code, u.failure.ref].filter(Boolean).join(" · "))}
        </Stack6>}
      {phase === "downloading" && !git && <Progress3 label={d.name + " 插件下载进度"} labelHidden value={u.percent} />}
    </Stack6>;
}
function grants(s, d) {
  const opened = providerIds.filter((id) => d.access[id]?.length);
  const rest = providerIds.filter((id) => !d.access[id]?.length);
  const edit = (agent) => go({ at: "access", id: d.id, agent, group: !("online" in d) });
  return <Stack6 gap="xs">
      <Row6 justify="between" gap="xs" wrap>
        <Text5 size="sm" weight="semibold">
          模型权限
        </Text5>
        {note(opened.length ? "已开放 " + opened.length + " 项服务" : "尚未开放服务")}
      </Row6>
      {opened.length > 0 && <Stack6 gap="none">
          {opened.map((id) => {
    const rule = d.access[id];
    return entry(
      id,
      agentNames[id],
      s.host.running ? () => edit(id) : void 0,
      note(rule === "*" ? "全部模型" : rule?.length + " 个模型")
    );
  })}
        </Stack6>}
      {!s.host.running ? note("启动中心后可以调整。") : rest.length > 0 && <Select4
    label="开放其他服务"
    labelHidden
    placeholder={opened.length ? "开放其他服务…" : "选择要开放的服务…"}
    value=""
    options={rest.map((value) => ({ value, label: agentNames[value] }))}
    disabled={busy()}
    onChange={(value) => {
      const agent = rest.find((id) => id === value);
      if (agent) edit(agent);
    }}
  />}
    </Stack6>;
}
function sharing(s, d) {
  return <Stack6 gap="sm">
      <Text5 size="sm" weight="semibold">
        二次分享与中转
      </Text5>
      {withHelp(
    "二次分享",
    "允许「" + displayName(d) + "」作为中心，把本机授权给它的直连模型再分享给其他工作机。",
    <Switch
      label="允许二次分享"
      checked={!!d.canRelay}
      disabled={busy() || !s.host.running}
      onChange={(enabled) => act({ type: "setRelay", id: d.id, enabled })}
    />
  )}
      {note("中转机可见对话与工具数据。只允许转发一次。", "warning")}
      {!s.host.running && note("启动中心后可调整二次分享。")}
      {!d.groupId && relayGrants(s, d)}
    </Stack6>;
}
function relayGrants(s, d) {
  const listed = s.host.relayModels ?? [];
  const saved = d.relays ?? [];
  const draft = read7(relays);
  const edit = draft?.id === d.id ? draft : { id: d.id, models: saved, query: "", page: 0 };
  const chosen = edit.models;
  const query = edit.query.trim().toLowerCase();
  const missing = chosen.filter((id) => !listed.some((m) => m.id === id));
  const rows = [
    ...listed.map((m) => ({
      id: m.id,
      label: m.name || m.id,
      description: "中转编号 " + m.id.slice(6, 12)
    })),
    ...missing.map((id) => ({
      id,
      label: "中转编号 " + id.slice(6, 12),
      description: "上游已离线，取消勾选后保存即可移除。"
    }))
  ].filter((row) => !query || (row.label + " " + row.description).toLowerCase().includes(query));
  const pages = Math.max(1, Math.ceil(rows.length / pageSize2));
  const index = Math.min(edit.page, pages - 1);
  const changed = chosen.length !== saved.length || chosen.some((id) => !saved.includes(id));
  const pending = busy() || !s.host.running;
  const grouped = !("online" in d);
  const tight = saved.some((id) => !chosen.includes(id));
  const toggle = (id, enabled) => set7(relays, {
    ...edit,
    models: enabled ? [...chosen, id] : chosen.filter((x) => x !== id)
  });
  return <Stack6 gap="xs">
      {withHelp(
    "下游授权",
    "只列中心已授权可二次分享的模型。勾选" + (grouped ? "整组" : "这台工作机") + "可用的中转模型，默认不开放。",
    <Text5 size="sm" weight="medium">
          下游授权模型
        </Text5>
  )}
      {(listed.length + missing.length > pageSize2 || query) && <Input5
    label="搜索中转模型"
    type="search"
    maxLength={96}
    value={edit.query}
    onChange={(query2) => set7(relays, { ...edit, query: query2, page: 0 })}
  />}
      {rows.slice(index * pageSize2, (index + 1) * pageSize2).map((row) => <Checkbox
    key={row.id}
    label={row.label}
    description={row.description}
    checked={chosen.includes(row.id)}
    disabled={pending || chosen.length >= 256 && !chosen.includes(row.id)}
    onChange={(enabled) => toggle(row.id, enabled)}
  />)}
      {!rows.length && note(query ? "没有匹配的模型。" : "暂无可二次分享的模型。")}
      {pages > 1 && <Row6 gap="xs">
          <Button6
    size="sm"
    variant="ghost"
    disabled={!index}
    onPress={() => set7(relays, { ...edit, page: index - 1 })}
  >
            上一页
          </Button6>
          {note(index + 1 + " / " + pages)}
          <Button6
    size="sm"
    variant="ghost"
    disabled={index + 1 >= pages}
    onPress={() => set7(relays, { ...edit, page: index + 1 })}
  >
            下一页
          </Button6>
        </Row6>}
      {chosen.length > 0 && note("已选 " + chosen.length + " / 256")}
      {tight && note(disconnectWarning(grouped), "warning")}
      {changed && <Row6 gap="xs">
          <Button6
    size="sm"
    variant="solid"
    tone={tight ? "danger" : "accent"}
    disabled={pending}
    onPress={() => act({ type: grouped ? "setGroupRelays" : "setRelays", id: d.id, models: chosen })}
  >
            保存授权
          </Button6>
          <Button6 size="sm" variant="ghost" disabled={busy()} onPress={() => set7(relays, null)}>
            取消
          </Button6>
        </Row6>}
    </Stack6>;
}
function disconnectWarning(grouped) {
  return "收紧后会立即断开" + (grouped ? "组内所有在线工作机" : "这台工作机") + "，正在运行的任务会停止。";
}
function limits(s, d) {
  const mode = s.host.usage.settings.mode;
  if (!d.usage || mode !== "smart" && mode !== "fixed") return null;
  const saved = d.usage.limit;
  const form = read7(limit);
  const weight = ["", "低", "普通", "高"][saved.weight];
  const title2 = saved.paused ? "已暂停" : weight + "优先级 · " + (saved.daily ? "每日 " + saved.daily + " 轮" : "不限每日轮数");
  const invalid = !!form && (!/^(0|[1-9]\d{0,4})$/.test(form.daily) || Number(form.daily) > 1e4);
  const next = form ? { ...form.limit, daily: Number(form.daily) } : saved;
  const dirty = JSON.stringify(next) !== JSON.stringify(saved);
  return <Collapsible
    title={"限额 · " + title2}
    open={!!form}
    onChange={(v) => set7(limit, v ? { limit: saved, daily: String(saved.daily) } : null)}
  >
      {form && <Stack6 gap="sm">
          {withHelp(
    "限额",
    "优先级决定中心繁忙时分配到的请求份额。达到每日上限后当天不再接受新请求。",
    <RadioGroup
      label="优先级"
      orientation="horizontal"
      disabled={busy()}
      options={[
        { label: "低", value: "1" },
        { label: "普通", value: "2" },
        { label: "高", value: "3" }
      ]}
      value={String(form.limit.weight)}
      onChange={(v) => set7(limit, {
        ...form,
        limit: { ...form.limit, weight: v === "3" ? 3 : v === "1" ? 1 : 2 }
      })}
    />
  )}
          <Input5
    label="每日上限（轮，0 不限）"
    value={form.daily}
    invalid={invalid}
    maxLength={5}
    disabled={busy()}
    onChange={(daily) => set7(limit, { ...form, daily })}
  />
          {invalid && note("请填 0 至 10000 的整数。", "danger")}
          <Switch
    label="暂停新请求"
    checked={form.limit.paused}
    disabled={busy()}
    onChange={(paused) => set7(limit, { ...form, limit: { ...form.limit, paused } })}
  />
          {dirty && <Row6>
              <Button6
    size="sm"
    variant="solid"
    tone="accent"
    disabled={busy() || invalid}
    onPress={() => act({ type: "setDeviceLimit", id: d.id, limit: next })}
  >
                保存限额
              </Button6>
            </Row6>}
        </Stack6>}
    </Collapsible>;
}
function metric(label, value) {
  return <Box4 gap="none" shrink={false}>
      {note(label)}
      <Text5 weight="semibold">{value}</Text5>
    </Box4>;
}
function overview(stats) {
  const missing = stats.turns - stats.reported;
  return <Box4 background="muted" padding="sm" radius="md" gap="xs">
      {stats.turns ? <Row6 justify="between" gap="sm" wrap>
          {metric("对话轮数", String(stats.turns))}
          {metric(
    missing && stats.reported ? "已知 Token" : "Token",
    stats.reported ? millions(stats.tokens) : "未知"
  )}
          {metric(
    stats.priced && partialEstimate(stats) ? "API 估算（部分）" : "API 估算",
    priceLabel(stats)
  )}
        </Row6> : note("本期暂无用量")}
      {(missing > 0 || stats.blocked > 0) && <Row6 justify="between" gap="xs" wrap>
          {missing > 0 && note(missing + " 轮未返回 Token")}
          {stats.blocked > 0 && note("拦截 " + stats.blocked + " 次", "warning")}
        </Row6>}
      {stats.priced < stats.tokens && note("已知用量中有 " + millions(stats.tokens - stats.priced) + " 未估价", "warning")}
    </Box4>;
}
function details(stats) {
  const parts2 = tokenParts(stats);
  return <Stack6 gap="xs">
      {parts2.length ? <Row6 justify="between" gap="sm" wrap>
          {parts2.map(([label, value]) => <Box4 key={label} gap="none" shrink={false}>
              {note(label)}
              <Text5 size="sm" weight="medium">
                {value}
              </Text5>
            </Box4>)}
        </Row6> : note("未返回 Token 明细")}
      {note(estimate(stats))}
    </Stack6>;
}
function modelRow(m, expanded) {
  const partial = m.reported > 0 && m.reported < m.turns;
  const name = m.model || "默认模型";
  const provider = [agentNames[m.agent], m.effort].filter(Boolean).join(" · ");
  const amount = m.reported ? (partial ? "已知 " : "") + millions(m.tokens) : "Token 未知";
  const turns = m.turns + " 轮";
  if (expanded)
    return <Stack6 gap="xs">
        <Text5 size="sm" weight="semibold">
          {name}
        </Text5>
        <Row6 justify="between" gap="xs" wrap>
          {note(provider + " · " + turns)}
          <Text5 size="sm" weight="medium">
            {amount}
          </Text5>
        </Row6>
        {m.reported > 0 && details(m)}
      </Stack6>;
  return <Box4 direction="row" gap="sm" align="start">
      <Box4 grow minWidth={0} gap="none">
        <Text5 size="sm" weight="medium" truncate>
          {name}
        </Text5>
        {note(provider)}
      </Box4>
      <Box4 align="end" shrink={false} gap="none">
        <Text5 size="sm" weight="medium">
          {amount}
        </Text5>
        {note(turns)}
      </Box4>
    </Box4>;
}
function usageHeading(stats, expanded) {
  if (expanded) return "用量明细";
  if (!stats.models.length) return "Token 构成与估价";
  return "模型用量";
}
function usagePanel(data2, title2 = "用量概览") {
  const selected2 = read7(period);
  const stats = data2[selected2];
  const expanded = read7(usageExpanded);
  const listed = stats.models.reduce((n, m) => n + m.turns, 0);
  return <Stack6 gap="sm">
      {title2 && <Text5 size="sm" weight="semibold">
          {title2}
        </Text5>}
      <Tabs
    label="统计周期"
    value={selected2}
    onChange={(v) => {
      const next = usagePeriods.find((p) => p.value === v);
      if (next && next.value !== selected2) {
        set7(period, next.value);
        set7(usageExpanded, false);
      }
    }}
  >
        {usagePeriods.map(({ value, label }) => <Tab key={value} label={label} value={value}>
            {selected2 === value && overview(stats)}
          </Tab>)}
      </Tabs>
      {(stats.models.length > 0 || stats.reported > 0) && withHelp(
    "用量估算",
    "1M = 100 万 Token。按厂商公开的标准 API 价估算，实际费用以账单为准。无法确认单价、计价档位或用量明细的部分未计入。",
    <Row6 justify="between" gap="xs">
            {note(usageHeading(stats, expanded))}
            <Button6 size="sm" variant="ghost" onPress={() => set7(usageExpanded, !expanded)}>
              {expanded ? "收起明细" : "查看明细"}
            </Button6>
          </Row6>
  )}
      {expanded && stats.reported > 0 && details(stats)}
      {stats.models.length > 0 && <Box4 maxHeight={expanded ? 360 : 220} scroll="y" gap="sm">
          {stats.models.map((m, i) => <Stack6 key={i} gap="sm">
              {expanded && <Separator />}
              {modelRow(m, expanded)}
            </Stack6>)}
          {listed < stats.turns && note("只列出使用最多的 " + stats.models.length + " 项")}
        </Box4>}
    </Stack6>;
}
function usage2(s, d) {
  const mode = s.host.usage.settings.mode;
  if (!d.usage || mode === "off") return null;
  return <Stack6 gap="sm">
      {usagePanel(d.usage)}
      {(mode === "smart" || mode === "fixed") && d.usage.status && note("最近状态 · " + d.usage.status, "warning")}
      {limits(s, d)}
      <Separator />
    </Stack6>;
}
function devicePage(s, d) {
  const shown = displayName(d);
  const original = originalName(d);
  return <Stack6 gap="sm">
      <Stack6 gap="xs">
        {back(
    shown,
    { at: "home" },
    <Badge3 tone={d.online ? "success" : "neutral"}>{d.online ? "在线" : "离线"}</Badge3>
  )}
        {original && note("原名 " + original)}
        {deviceInfo(s, d)}
      </Stack6>
      <Separator />
      <Stack6 gap="xs">
        <Text5 size="sm" weight="semibold">
          设备备注
        </Text5>
        {aliasField({
    kind: "device",
    id: d.id,
    current: d.alias,
    original: d.name
  })}
      </Stack6>
      {deviceMembership(s, d)}
      <Separator />
      {usage2(s, d)}
      {!d.groupId && grants(s, d)}
      {sharing(s, d)}
      <Separator />
      {guarded(
    "revoke/" + d.id,
    "移除设备",
    "「" + shown + "」" + (original ? "（原名 " + original + "）" : "") + "会立即断开，再次使用需要重新配对。",
    { type: "revoke", id: d.id },
    { beside: note("设备编号 " + d.id.slice(0, 8)) }
  )}
    </Stack6>;
}
function groupPage(s, group) {
  return <Stack6 gap="sm">
      {groupHeader(s, group)}
      <Separator />
      {note("模型配置对整组生效。用量限额与二次分享仍按工作机设置。")}
      {grants(s, group)}
      {s.host.relayModels?.length || group.relays?.length ? relayGrants(s, group) : null}
      {s.host.running && <Separator />}
      {s.host.running && dissolve(group)}
    </Stack6>;
}
function recoverLogin(s, agent) {
  const { enabled, error: error2, accounts: accounts2, ids } = poolOf(s, agent);
  if (!enabled || !error2 && (!accounts2 || accounts2.length > 1 || accounts2.some((a) => ids.includes(a.id))))
    return null;
  return <Stack6 gap="xs">
      {note(error2 || "中心选用的登录已失效。", "warning")}
      {guarded(
    "default/" + agent,
    "恢复默认登录",
    "所有工作机的 " + agentNames[agent] + " 新会话都会改用中心的默认登录。",
    agent === "codex" ? { type: "setCodexPool", enabled: false, ids: [] } : { type: "setProfilePool", agent, enabled: false, ids: [] }
  )}
    </Stack6>;
}
var pageSize2 = 10;
function picker(edit, listed) {
  const missing = edit.selected.filter((id) => !listed?.some((m) => m.model === id));
  const query = edit.query.trim().toLowerCase();
  const rows = [
    ...missing.map((model) => ({ model, displayName: listed ? "中心当前没有此模型" : "已开放" })),
    ...listed ?? []
  ].filter((m) => (m.model + " " + m.displayName).toLowerCase().includes(query));
  const pages = Math.max(1, Math.ceil(rows.length / pageSize2));
  const index = Math.min(edit.page, pages - 1);
  return <Stack6 gap="xs">
      {(query || (listed?.length ?? 0) > pageSize2) && <Input5
    label="搜索模型"
    type="search"
    value={edit.query}
    maxLength={96}
    onChange={(query2) => set7(access, { ...edit, query: query2, page: 0 })}
  />}
      {rows.slice(index * pageSize2, (index + 1) * pageSize2).map((row) => <Checkbox
    key={row.model}
    label={row.model}
    description={row.displayName !== row.model ? row.displayName : void 0}
    checked={edit.selected.includes(row.model)}
    disabled={busy()}
    onChange={(v) => set7(access, {
      ...edit,
      selected: v ? [...edit.selected, row.model] : edit.selected.filter((id) => id !== row.model)
    })}
  />)}
      {!rows.length && query && note("没有匹配的模型。")}
      {pages > 1 && <Row6 gap="xs">
          <Button6
    size="sm"
    variant="ghost"
    disabled={!index}
    onPress={() => set7(access, { ...edit, page: index - 1 })}
  >
            上一页
          </Button6>
          {note(index + 1 + " / " + pages)}
          <Button6
    size="sm"
    variant="ghost"
    disabled={index + 1 >= pages}
    onPress={() => set7(access, { ...edit, page: index + 1 })}
  >
            下一页
          </Button6>
        </Row6>}
    </Stack6>;
}
function accessPage(s, d, agent) {
  const edit = read7(access) ?? { mode: "off", selected: [], query: "", page: 0 };
  const runtime = s.cli?.items.find((item) => item.id === agent);
  const reading = readingModels(agent);
  const preparing = !!runtime && !runtime.current && ["checking", "downloading", "verifying"].includes(runtime.status);
  const catalog = s.host.catalog;
  const listed = catalog?.agent === agent ? catalog.models : void 0;
  const pooling = poolAgents.find((id) => id === agent);
  const models = edit.mode === "all" ? "*" : edit.mode === "off" ? [] : edit.selected;
  const previous = d.access[agent];
  const tight = models !== "*" && (previous === "*" || !!previous?.some((id) => !models.includes(id)));
  const changed = models === "*" ? previous !== "*" : previous === "*" || (previous?.length || 0) !== models.length || models.some((id) => !previous?.includes(id));
  const grouped = !("online" in d);
  const done = { at: grouped ? "group" : "device", id: d.id };
  const original = grouped ? "" : originalName(d);
  return <Stack6 gap="sm">
      {withHelp(
    "授权",
    needs[agent] + (catalog?.agent === agent && catalog.toolMode === "native" ? "旧版工作机和首次握手失败的会话使用文本约定。" : ""),
    back(agentNames[agent], done)
  )}
      {note(
    grouped ? "分组「" + d.name + "」· 对整组生效" : "授权对象　" + displayName(d) + (original ? "（原名 " + original + "）" : "")
  )}
      {catalog?.agent === agent && catalog.toolMode && note(
    catalog.toolMode === "text" ? "中心预检未通过，使用文本约定。" : catalog.toolMode === "mixed" ? "部分登录支持原生工具，其余使用文本约定。" : "中心已支持原生工具。"
  )}
      {pooling && recoverLogin(s, pooling)}
      <RadioGroup
    label="开放范围"
    labelHidden
    value={edit.mode}
    options={[
      { value: "off", label: "关闭" },
      { value: "all", label: "全部模型", description: "包括以后新增的模型" },
      {
        value: "selected",
        label: "指定模型" + (edit.mode === "selected" ? " · 已选 " + edit.selected.length : "")
      }
    ]}
    disabled={busy()}
    onChange={(mode) => {
      if (mode !== "all" && mode !== "selected" && mode !== "off") return;
      set7(access, { ...edit, mode, page: 0, query: "" });
      if (mode === "selected" && !listed) return act({ type: "hostModels", agent });
    }}
  />
      {preparing && <Progress3
    label={"正在准备 " + agentNames[agent] + "，完成后自动读取模型"}
    value={runtime?.total ? Math.floor(100 * (runtime.received ?? 0) / runtime.total) : void 0}
  />}
      {runtime?.status === "error" && <Stack6 gap="xs">
          {note(runtime.message || "运行环境异常", "danger")}
          {runtimeLink(runtime.id)}
        </Stack6>}
      {runtime?.status === "login" && !reading && !listed && <Stack6 gap="xs">
          {note("需登录后才能读取模型。", "warning")}
          {runtimeLink(runtime.id)}
        </Stack6>}
      {edit.mode === "selected" && picker(edit, listed)}
      <Row6 justify="between" gap="xs">
        {listed && note(listed.length + " 个可用模型")}
        <Button6
    size="sm"
    variant="ghost"
    disabled={busy() || preparing}
    onPress={() => act({ type: "hostModels", agent })}
  >
          {reading ? "正在读取模型…" : listed ? "重新读取" : "读取模型"}
        </Button6>
      </Row6>
      {tight && note(disconnectWarning(grouped), "warning")}
      <Button6
    variant="solid"
    tone={tight ? "danger" : "accent"}
    disabled={!s.host.running || busy() || !changed || edit.mode === "selected" && !edit.selected.length}
    onPress={async () => {
      if (await act({ type: grouped ? "setGroupAccess" : "setAccess", id: d.id, agent, models }))
        go(done);
    }}
  >
        保存
      </Button6>
    </Stack6>;
}

import { Button as Button7, read as read8, Row as Row7, Select as Select5, set as set8, Stack as Stack7 } from "orca";
function endpoint(address2, port2) {
  if (!address2) return "监听设置";
  return address2 === "all" ? "全部私网 · " + port2 : address2 + ":" + port2;
}
function interfaceLabel(h, ip) {
  if (ip === "127.0.0.1") return "仅本机 · " + ip;
  const name = h.interfaces.find((row) => row.address === ip)?.name;
  return name ? name + " · " + ip : ip;
}
function addressSelect(h, selected2, onChange) {
  return withHelp(
    "监听网卡",
    "按网卡的 IPv4 地址监听。全部私网包括局域网、Tailscale 和本机回环，不含公网。网卡变化后点刷新。" + (h.listening.length ? "\n正在监听\n" + h.listening.map((ip) => interfaceLabel(h, ip)).join("\n") : ""),
    <Select5
      label="监听网卡"
      value={selected2}
      disabled={busy() || !h.addresses.length}
      options={[
        { value: "all", label: "全部私网网卡" },
        ...h.addresses.map((ip) => ({ value: ip, label: interfaceLabel(h, ip) })),
        ...selected2 !== "all" && !h.addresses.includes(selected2) ? [{ value: selected2, label: selected2 + " · 不可用" }] : []
      ]}
      onChange={onChange}
    />
  );
}
function networkSettings(s) {
  const h = s.host;
  if (!h.address) return note("未取得监听地址，请刷新。", "warning");
  const draft = read8(listenDraft);
  const selected2 = draft === "all" || h.addresses.includes(draft) ? draft : h.address;
  const disabled = busy() || installing(s);
  return <Stack7 gap="xs">
      {addressSelect(h, selected2, (v) => set8(listenDraft, v))}
      {selected2 !== h.address && <Stack7 gap="xs">
          {selected2 === "all" ? note("请确认所有接入的私网都可信。", "warning") : note("其他地址将停止监听。仍在使用的地址不能移除。", "warning")}
          <Row7 gap="xs">
            <Button7
    size="sm"
    tone="accent"
    variant="solid"
    disabled={disabled || !h.addresses.length}
    onPress={async () => {
      if (await act({ type: "listenHost", address: selected2 })) set8(listenDraft, "");
    }}
  >
              应用监听
            </Button7>
            <Button7 size="sm" variant="ghost" disabled={disabled} onPress={() => set8(listenDraft, "")}>
              取消
            </Button7>
          </Row7>
        </Stack7>}
    </Stack7>;
}

import {
  atom as atom4,
  Badge as Badge4,
  Box as Box5,
  Button as Button8,
  Checkbox as Checkbox2,
  CodeView as CodeView2,
  Collapsible as Collapsible2,
  Input as Input6,
  read as read9,
  RelativeTime,
  Row as Row8,
  Select as Select6,
  set as set9,
  Slider,
  Stack as Stack8,
  Switch as Switch2,
  Text as Text6
} from "orca";
var advanced = atom4(false);
var quotaOpen = atom4(false);
var modes = { off: "关闭", observe: "仅统计", smart: "智能限速", fixed: "固定限速" };
function title(text) {
  return <Text6 size="sm" weight="semibold">
      {text}
    </Text6>;
}
function breakable(value) {
  return value.replace(/[^\s-]{17,}/gu, (word) => word.match(/.{1,12}/gu).join("​"));
}
function accountStatus(agent, a) {
  const sessions2 = a.busy ? a.busy + " 个会话" : "";
  if (a.unavailable) return ["上次读取模型失败", sessions2].filter(Boolean).join(" · ");
  if (agent !== "codex") return sessions2 || "空闲";
  const known = a.session !== void 0 || a.weekly !== void 0;
  const usable = !a.limited && known && a.session !== 0 && a.weekly !== 0;
  const quota = a.limited ? "额度受限" : [
    a.session !== void 0 && "5 小时剩余 " + percent(a.session),
    a.weekly !== void 0 && "周剩余 " + percent(a.weekly)
  ].filter(Boolean).join(" · ") || "额度未知";
  return [quota, !usable && "暂不可用", sessions2 || usable && "空闲"].filter(Boolean).join(" · ");
}
function accounts(s, agent) {
  const { enabled, ids, accounts: accounts2 = [], error: error2 } = poolOf(s, agent);
  const codex = agent === "codex";
  const editing = read9(pool);
  const opened = editing?.agent === agent;
  const pending = locked() || installing(s);
  const load = () => act(codex ? { type: "loadCodexAccounts" } : { type: "loadProfiles", agent });
  const save = (enabled2, ids2) => act(codex ? { type: "setCodexPool", enabled: enabled2, ids: ids2 } : { type: "setProfilePool", agent, enabled: enabled2, ids: ids2 });
  const listed = accounts2.map((a) => a.id);
  const selected2 = opened && editing.ids || (enabled ? ids : codex ? listed : []);
  const chosen = listed.filter((id) => selected2.includes(id));
  const missing = ids.filter((id) => !listed.includes(id)).length;
  const tooMany = chosen.length > 32;
  const changed = !enabled || chosen.length !== ids.length || chosen.some((id) => !ids.includes(id));
  const used = ids.filter((id) => listed.includes(id)).length;
  return <Collapsible2
    key={agent}
    title={agentNames[agent] + (error2 ? " · 读取失败" : enabled ? " · 使用 " + used + " 个登录" : " · 默认登录")}
    open={opened}
    disabled={!opened && pending}
    onChange={(v) => {
      set9(pool, v ? { agent, ids: null } : null);
      if (v) return load();
    }}
  >
      {opened && <Stack8 gap="sm">
          {accounts2.map((a) => <Checkbox2
    key={a.id}
    label={breakable(a.label + (a.plan ? " · " + a.plan : ""))}
    description={accountStatus(agent, a)}
    checked={chosen.includes(a.id)}
    disabled={pending}
    onChange={(v) => set9(pool, { agent, ids: v ? [...chosen, a.id] : chosen.filter((x) => x !== a.id) })}
  />)}
          {error2 && note(error2, "warning")}
          {!error2 && enabled && missing > 0 && note(missing + " 个选中的登录已失效，保存后移除。", "warning")}
          {tooMany && note("最多选择 32 个。", "danger")}
          <Row8 wrap gap="xs">
            <Button8
    size="sm"
    variant="solid"
    tone="accent"
    disabled={pending || !!error2 || !chosen.length || tooMany || !changed}
    onPress={() => save(true, chosen)}
  >
              {enabled ? "保存" : "启用分配"}
            </Button8>
            {enabled && <Button8 size="sm" variant="ghost" disabled={pending} onPress={() => save(false, [])}>
                恢复默认登录
              </Button8>}
            <Button8 size="sm" variant="ghost" disabled={pending} onPress={load}>
              重新读取
            </Button8>
          </Row8>
          {agent === "cursor" && <Stack8 gap="xs">
              {withHelp(
    "Cursor 登录",
    "增加登录时在原命令旁放一个独立登录的脚本。",
    note("只勾选可信命令。")
  )}
              <CodeView2 code={"%LOCALAPPDATA%\\cursor-agent\\agent-orca-work.cmd"} wrap maxHeight="sm" />
            </Stack8>}
          {agent === "pi" && <Stack8 gap="xs">
              {withHelp(
    "Pi 登录",
    "要增加登录，在中心终端运行下面的命令，再用 /login 登录。",
    note("新增登录命令")
  )}
              <CodeView2 code="pi --agent-dir ~/.pi/profiles/work" wrap maxHeight="sm" />
            </Stack8>}
        </Stack8>}
    </Collapsible2>;
}
function quotas(groups, settings) {
  const smart = settings.mode === "smart";
  if (!groups.length) return null;
  const opened = read9(quotaOpen);
  const slowed = smart && groups.some((g) => g.rate < settings.hourly);
  return <Collapsible2
    title={"Codex 额度" + (slowed ? " · 正在限速" : "")}
    open={opened}
    onChange={(v) => set9(quotaOpen, v)}
  >
      {opened && <Box5 maxHeight={260} scroll="y" gap="sm">
          {groups.map((g, i) => {
    const info = [
      g.short !== void 0 && "5 小时剩 " + percent(g.short),
      g.week !== void 0 && "周剩 " + percent(g.week),
      g.weekend !== void 0 && "周末需求 " + percent(g.weekend)
    ].filter(Boolean);
    return <Stack8 key={i} gap="xs">
                <Row8 justify="between" gap="xs" wrap>
                  <Text6 size="sm" weight="medium">
                    {g.label}
                  </Text6>
                  {smart && <Badge4 tone={g.rate ? "neutral" : "warning"}>
                      {g.rate ? g.rate + " 轮/小时" : "已暂停"}
                    </Badge4>}
                </Row8>
                {info.length > 0 && note(info.join(" · "))}
                {g.target !== void 0 && g.left !== void 0 && note("今日分配 " + percent(g.target) + " · 还可用 " + percent(g.left) + " 周额度")}
                {smart && g.rate < settings.hourly && g.reason && note(g.reason, "warning")}
                {g.at > 0 && note(
      <>
                      更新于 <RelativeTime at={g.at} />
                    </>
    )}
              </Stack8>;
  })}
        </Box5>}
    </Collapsible2>;
}
function metering(s) {
  const { settings, groups, error: error2 } = s.host.usage;
  const form = read9(usage);
  const value = form?.settings ?? settings;
  const hourly = form?.hourly ?? String(settings.hourly);
  const smart = value.mode === "smart";
  const active = smart || value.mode === "fixed";
  const pending = locked() || installing(s);
  const invalid = active && (!/^[1-9]\d{0,2}$/.test(hourly) || Number(hourly) > 600);
  const next = {
    ...smart ? value : settings,
    mode: value.mode,
    steps: value.steps,
    hourly: active ? Number(hourly) : settings.hourly
  };
  const dirty = JSON.stringify(settings) !== JSON.stringify(next);
  const patch = (values) => set9(usage, { settings: { ...value, ...values }, hourly });
  const opened = read9(advanced) || invalid;
  const modeHelp = {
    off: "开启后只在中心记录用量，不保存对话。",
    observe: "只统计用量，不限速。",
    smart: "Codex 随余额调速，其他服务按固定上限。使用 Codex 后显示额度和限速原因。",
    fixed: "按固定速度分配，可给每台工作机另设日限。"
  }[value.mode];
  const impact = value.mode === "off" && settings.mode !== "off" ? settings.mode === "observe" ? "保存后停止统计。" : "保存后停止统计，并解除限速和暂停。" : value.mode === "observe" && (settings.mode === "smart" || settings.mode === "fixed") ? "保存后解除限速和暂停。" : "";
  return <Stack8 gap="sm">
      {title("用量")}
      {error2 && note(error2, "danger")}
      {withHelp(
    "用量模式",
    modeHelp,
    <Select6
      label="用量模式"
      labelHidden
      value={value.mode}
      disabled={pending}
      options={Object.entries(modes).map(([value2, label]) => ({ value: value2, label }))}
      onChange={(mode) => {
        if (mode === "smart" || mode === "fixed") patch({ mode });
        else if (mode === "off" || mode === "observe")
          set9(usage, { settings: { ...settings, mode }, hourly: String(settings.hourly) });
      }}
    />
  )}
      {impact && note(impact, "warning")}
      {smart && <Slider
    label="本人保留（%）"
    min={0}
    max={40}
    value={value.reserve}
    showValue
    disabled={pending}
    onChange={(reserve) => patch({ reserve })}
  />}
      {active && <Collapsible2 title="限速设置" open={opened} onChange={(v) => set9(advanced, v || invalid)}>
          {opened && <Stack8 gap="sm">
              <Input6
    label="每小时上限（轮）"
    maxLength={3}
    value={hourly}
    invalid={invalid}
    disabled={pending}
    onChange={(v) => set9(usage, { settings: value, hourly: v })}
  />
              {invalid && note("请填 1 至 600 的整数。", "danger")}
              <Slider
    label="Pi 和 Cursor 每轮调用上限"
    min={1}
    max={13}
    value={value.steps}
    showValue
    disabled={pending}
    onChange={(steps) => patch({ steps })}
  />
              {smart && <Switch2
    label="自动学习周末用量"
    checked={value.auto}
    disabled={pending}
    onChange={(auto) => patch({ auto })}
  />}
              {smart && <Slider
    label={value.auto ? "学习前的周末比例（%）" : "周末用量占工作日（%）"}
    min={10}
    max={100}
    value={value.weekend}
    showValue
    disabled={pending}
    onChange={(weekend) => patch({ weekend })}
  />}
            </Stack8>}
        </Collapsible2>}
      {dirty ? <Row8 gap="xs">
          <Button8
    size="sm"
    variant="solid"
    tone="accent"
    disabled={pending || invalid}
    onPress={() => act({ type: "setUsage", settings: next })}
  >
            保存用量设置
          </Button8>
          <Button8 size="sm" variant="ghost" disabled={pending} onPress={() => set9(usage, null)}>
            取消
          </Button8>
        </Row8> : (smart || value.mode === "observe") && quotas(groups, settings)}
    </Stack8>;
}
function myNameField(s) {
  const draft = read9(myName);
  const value = draft ?? s.name;
  const trimmed = value.trim();
  const dirty = value !== s.name;
  const invalid = !trimmed || trimmed.length > 40;
  const pending = busy() || installing(s);
  const save = async () => {
    if (!dirty || invalid || pending) return;
    if (await act({ type: "setName", name: trimmed })) set9(myName, null);
  };
  return <Stack8 gap="xs">
      {title("我的名称")}
      {withHelp(
    "我的名称",
    "工作机上显示的中心名称，也用于新配对。保存无需重启。工作机已有备注时，优先显示备注。",
    <Input6
      label="我的名称"
      labelHidden
      maxLength={40}
      value={value}
      invalid={dirty && invalid}
      disabled={pending}
      onChange={(v) => set9(myName, v)}
      onSubmit={save}
    />
  )}
      {dirty && invalid && note("请填 1 到 40 个字。", "danger")}
      {dirty && <Row8 gap="xs">
          <Button8 size="sm" variant="solid" tone="accent" disabled={pending || invalid} onPress={save}>
            保存名称
          </Button8>
          <Button8 size="sm" variant="ghost" disabled={pending} onPress={() => set9(myName, null)}>
            取消
          </Button8>
        </Row8>}
    </Stack8>;
}
function settingsPage(s) {
  const available = pooled(s);
  return <Stack8 gap="md">
      {back("中心设置", { at: "home" })}
      {myNameField(s)}
      {s.host.running && networkSettings(s)}
      {withHelp(
    "自动更新工作机",
    "只控制本中心。中心向工作机发送签名包，工作机空闲后安装。关闭后仍可在设备详情中手动更新。",
    <Switch2
      label="自动更新工作机"
      checked={s.host.autoUpdate}
      disabled={busy() || installing(s)}
      onChange={(enabled) => act({ type: "setAutoUpdate", enabled })}
    />
  )}
      {available.length > 0 && <Stack8 gap="xs">
          {withHelp("账号分配", "有多个登录时，新会话优先选空闲的。", title("账号分配"))}
          {available.map((agent) => accounts(s, agent))}
        </Stack8>}
      {metering(s)}
      {s.host.running && guarded(
    "stop",
    "停止中心",
    "所有工作机会断开，正在运行的任务会停止。",
    { type: "stopHost" },
    { beside: note("停止后工作机不能使用中心模型"), after: () => go({ at: "home" }) }
  )}
    </Stack8>;
}

var adding = atom5(false);
var expandedGroups = atom5([]);
function requests(s) {
  return s.host.pending.map((p) => {
    const choices = read10(pairingGroups);
    const selected2 = choices.find((c) => c.id === p.id && c.code === p.code);
    const group = s.host.groups.find((g) => g.id === selected2?.groupId);
    return <Callout3 key={p.id} title={p.name + " 请求配对"} tone="warning" icon="link">
        <Stack9 gap="xs">
          <Heading>{p.code}</Heading>
          <Text7 size="xs">工作机显示相同号码时再允许。</Text7>
          {s.host.groups.length > 0 && <Select7
      label="配对后加入"
      options={groupOptions(s)}
      value={group?.id ?? "none"}
      disabled={busy()}
      onChange={(groupId) => {
        const others = choices.filter((c) => c.id !== p.id);
        set10(
          pairingGroups,
          groupId === "none" ? others : [...others, { id: p.id, code: p.code, groupId }]
        );
      }}
    />}
          {group && note("配对后立即生效 · " + modelSummary(group))}
          <Row9 gap="xs">
            <Button9
      size="sm"
      variant="solid"
      tone="accent"
      disabled={busy() || !p.code}
      onPress={async () => {
        if (!await act({
          type: "decide",
          id: p.id,
          accept: true,
          ...group && { groupId: group.id, code: p.code }
        }))
          return;
        if (group) return;
        const known = read10(current)?.host.devices.some((d) => d.id === p.id);
        if (known && read10(view).at === "home") go({ at: "device", id: p.id });
      }}
    >
              号码一致，允许
            </Button9>
            <Button9
      size="sm"
      variant="outline"
      disabled={busy()}
      onPress={() => act({ type: "decide", id: p.id, accept: false })}
    >
              拒绝
            </Button9>
          </Row9>
        </Stack9>
      </Callout3>;
  });
}
function settingsButton() {
  return <IconButton3
    icon="settings"
    label="中心设置"
    size="sm"
    variant="ghost"
    onPress={() => go({ at: "settings" })}
  />;
}
function start(s) {
  const h = s.host;
  const ips = h.addresses;
  const selected2 = [read10(address), h.address].find((x) => ips.length && (x === "all" || ips.includes(x))) || ips.find((x) => x !== "127.0.0.1") || ips[0] || "";
  const digits = read10(port) ?? String(h.port);
  const valid = /^\d{4,5}$/.test(digits) && Number(digits) >= 1024 && Number(digits) <= 65535;
  const name = localName(s).trim();
  const autoStart = read10(resume) ?? h.autoStart;
  const opened = read10(listening) || !valid || !name;
  return <Stack9 gap="sm">
      <Stack9 gap="xs">
        {withHelp(
    "启动中心",
    "工作机使用本机登录的模型和额度。" + (s.runtime.source === "managed" ? "共享 Codex 前，在「运行环境」中打开 Codex 的登录引导。" : ""),
    <Row9 justify="between" gap="xs">
            <Text7 weight="semibold">共享本机模型</Text7>
            <Row9 gap="none">
              {refreshButton()}
              {settingsButton()}
            </Row9>
          </Row9>
  )}
        {note("仅在可信私网内启动。", "warning")}
      </Stack9>
      {!selected2 ? note("没有可用的内网地址。连接局域网或 Tailscale 后刷新。", "warning") : <Collapsible3
    title={"监听 " + endpoint(selected2, digits)}
    open={opened}
    onChange={(v) => set10(listening, v || !valid || !name)}
  >
          {opened && <Stack9 gap="sm">
              {nameInput(s, () => set10(listening, true))}
              {addressSelect(h, selected2, (v) => set10(address, v))}
              <Input7
    label="端口"
    value={digits}
    maxLength={5}
    invalid={!valid}
    disabled={busy()}
    onChange={(v) => set10(port, v)}
  />
              {!valid && note("端口应在 1024 至 65535 之间。", "danger")}
              <Switch3
    label="随插件自动启动"
    checked={autoStart}
    disabled={busy()}
    onChange={(v) => set10(resume, v)}
  />
            </Stack9>}
        </Collapsible3>}
      <Button9
    variant="solid"
    tone="accent"
    icon="play"
    disabled={!valid || !selected2 || !name || busy()}
    onPress={() => act({ type: "startHost", address: selected2, port: Number(digits), name, autoStart })}
  >
        启动中心
      </Button9>
    </Stack9>;
}
function running(s) {
  const h = s.host;
  return <Row9 justify="between" gap="xs">
      <Row9 gap="xs">
        <Badge5 tone="success">运行中</Badge5>
        <Button9 variant="ghost" size="sm" onPress={() => go({ at: "settings" })}>
          {endpoint(h.address, h.port)}
        </Button9>
      </Row9>
      <Row9 gap="none">
        {refreshButton()}
        {settingsButton()}
      </Row9>
    </Row9>;
}
function invite(s) {
  const { invitation: invitation2, expires, pending, listening: listening2, inviteAddress } = s.host;
  const selected2 = read10(inviteDraft);
  if (!pending.length && listening2.includes(selected2)) {
    return <Stack9 gap="xs">
        {withHelp(
      "邀请地址",
      "选择工作机可以连接的地址。生成新邀请后，上一份邀请立即失效。",
      <Select7
        label="邀请地址"
        value={selected2}
        disabled={busy()}
        options={listening2.map((ip) => ({ value: ip, label: interfaceLabel(s.host, ip) }))}
        onChange={(v) => set10(inviteDraft, v)}
      />
    )}
        {selected2 === "127.0.0.1" && note("仅同一台电脑可连接。", "warning")}
        <Row9 gap="xs">
          <Button9
      size="sm"
      variant="solid"
      tone="accent"
      disabled={locked()}
      onPress={async () => {
        if (await act({ type: "invite", address: selected2 })) set10(inviteDraft, "");
      }}
    >
            生成邀请
          </Button9>
          <Button9 size="sm" variant="ghost" disabled={busy()} onPress={() => set10(inviteDraft, "")}>
            取消
          </Button9>
        </Row9>
      </Stack9>;
  }
  if (!invitation2 || pending.length || read10(revealed) !== invitation2) return null;
  return <Box6 background="muted" padding="sm" gap="xs" radius="sm">
      {note("一次性邀请，请勿公开。", "warning")}
      {listening2.length > 1 && inviteAddress && note(interfaceLabel(s.host, inviteAddress))}
      <CodeView3 label="一次性邀请" code={invitation2} wrap maxHeight="sm" />
      <Row9 justify="between" gap="xs" wrap>
        <Text7 size="xs" muted>
          <RelativeTime2 at={expires} />
          到期
        </Text7>
        <Row9 gap="xs">
          <Button9
    size="sm"
    variant="ghost"
    disabled={busy()}
    onPress={() => listening2.length > 1 ? set10(inviteDraft, inviteAddress || listening2[0]) : act({ type: "invite" })}
  >
            重新生成
          </Button9>
          <Button9 size="sm" variant="ghost" onPress={() => set10(revealed, "")}>
            收起
          </Button9>
        </Row9>
      </Row9>
    </Box6>;
}
function updateIndicator(d) {
  const u = d.update;
  if (!u?.version) return;
  switch (updatePhase(d)) {
    case "available":
      if (u.canUpdate) return { icon: "download", text: "可更新", tone: "accent" };
      return;
    case "requesting":
      return { icon: "refresh", text: "已请求更新", tone: "accent" };
    case "downloading":
      return u.source === "git" ? { icon: "refresh", text: "核对版本", tone: "accent" } : { icon: "download", text: "下载 " + percent(u.percent), tone: "accent" };
    case "waiting":
      return u.needsSourceChange ? { icon: "warning", text: "待工作机确认", tone: "warning" } : { icon: "pause", text: "等待空闲", tone: "neutral" };
    case "installing":
      return { icon: "refresh", text: d.online ? "安装中" : "等待重连", tone: "accent" };
    case "error":
      return { icon: "error", text: "更新失败", tone: "danger" };
  }
}
function accessIndicator(s, d) {
  if (!d.relays?.length && !providerIds.some((id) => d.access[id]?.length))
    return { icon: "bot", text: "未开放模型", tone: "neutral" };
  const { mode } = s.host.usage.settings;
  if (!d.usage || mode !== "smart" && mode !== "fixed") return;
  const { limit: limit2, today } = d.usage;
  if (limit2.paused) return { icon: "pause", text: "已暂停", tone: "warning" };
  if (limit2.daily && today.turns >= limit2.daily)
    return { icon: "gauge", text: "已达日限", tone: "warning" };
}
function deviceRow(s, d) {
  const today = s.host.usage.settings.mode === "off" ? void 0 : d.usage?.today;
  const name = d.alias || d.name;
  const original = name === d.name ? "" : "（" + d.name + "）";
  const duplicate = s.host.devices.some((other) => other.id !== d.id && other.name === d.name);
  const connection = d.online ? "在线" : "离线";
  const version = d.update?.version ? "v" + d.update.version : "";
  const update = updateIndicator(d);
  const access2 = accessIndicator(s, d);
  return <List3 key={d.id} label={[name + original, connection, version].filter(Boolean).join(" · ")}>
      <ListItem3
    icon={update?.icon ?? access2?.icon ?? "terminal"}
    onPress={() => go({ at: "device", id: d.id })}
  >
        <Row9 justify="between" align="start" gap="xs">
          <Box6 grow minWidth={0} gap="xs">
            <Row9 gap="none" wrap>
              <Text7 weight="medium" size="sm">
                {name}
              </Text7>
              {original && note(original)}
            </Row9>
            {(duplicate || update || access2) && <Row9 gap="sm" wrap>
                {duplicate && note("#" + d.id.slice(0, 8))}
                {[update, access2].map(
    (item) => item && <Text7 key={item.text} size="xs" tone={item.tone} muted={item.tone === "neutral"}>
                        {item.text}
                      </Text7>
  )}
              </Row9>}
          </Box6>
          <Box6 shrink={false}>
            <Badge5 tone={d.online ? "success" : "neutral"}>
              {version ? d.online ? version : "离线 · " + version : connection}
            </Badge5>
          </Box6>
        </Row9>
        {today && <Row9 justify="between" gap="xs" wrap>
            {note(today.turns ? "今日 " + tokens(today) : "今日未使用")}
            {today.turns > 0 && note(usagePrice(today))}
          </Row9>}
      </ListItem3>
    </List3>;
}
function branch(s, group, members) {
  const id = group ? "group:" + group.id : "ungrouped";
  const name = group?.name ?? "未分组";
  const open2 = members.length > 0 && read10(expandedGroups).includes(id);
  const online = members.filter((d) => d.online).length;
  const total = s.host.usage.settings.mode === "off" ? null : groupToday(members);
  return <Stack9 key={id} gap="xs">
      <Box6 background="muted" radius="sm" paddingX="sm" paddingY="xs">
        <Row9 justify="between" gap="xs" align="center">
          <Box6 grow minWidth={0}>
            <Collapsible3
    title={name}
    open={open2}
    disabled={!members.length}
    onChange={(expanded) => {
      const rest = read10(expandedGroups).filter((key) => key !== id);
      set10(expandedGroups, expanded ? [...rest, id] : rest);
    }}
  />
          </Box6>
          <Box6 direction="row" gap="xs" align="center" shrink={false}>
            {note(online + "/" + members.length)}
            {group && <Button9
    size="sm"
    variant="ghost"
    tooltip={name + " · " + modelSummary(group)}
    onPress={() => go({ at: "group", id: group.id })}
  >
                {s.host.running ? "配置" : "查看"}
              </Button9>}
          </Box6>
        </Row9>
        {total && <Row9 justify="between" gap="xs" wrap>
            {note(total.tokens)}
            {total.price && note(total.price)}
          </Row9>}
      </Box6>
      {open2 && <Box6 direction="row" gap="xs">
          <Box6 width={8} shrink={false} />
          <Box6 grow minWidth={0} gap="xs">
            {members.map((d) => deviceRow(s, d))}
          </Box6>
        </Box6>}
    </Stack9>;
}
function devices(s) {
  const { devices: devices2, groups, invitation: invitation2, listening: listening2 } = s.host;
  const members = new Map(groups.map((g) => [g.id, []]));
  const ungrouped = [];
  for (const device of devices2) {
    const list = (device.groupId ? members.get(device.groupId) : void 0) ?? ungrouped;
    list.push(device);
  }
  return <Stack9 gap="xs">
      {withHelp(
    "添加工作机",
    "点「添加」生成一次性邀请，粘贴到工作机的「连接你的中心」。两端号码一致后再允许配对。新建分组后，配对时可直接选组，共用组内模型。",
    <Row9 justify="between" gap="xs">
          <Text7 size="sm" weight="semibold">
            工作机
          </Text7>
          {s.host.running && <Row9 gap="none">
              <Button9
      size="sm"
      variant="ghost"
      disabled={locked()}
      onPress={() => go({ at: "newGroup" })}
    >
                新建分组
              </Button9>
              <Button9
      size="sm"
      icon="add"
      variant="ghost"
      disabled={locked() || read10(adding) || !!read10(inviteDraft) || !!s.host.pending.length}
      onPress={async () => {
        if (invitation2) return set10(revealed, invitation2);
        if (listening2.length > 1) return set10(inviteDraft, listening2[0]);
        set10(adding, true);
        await act({ type: "invite" });
        set10(adding, false);
      }}
    >
                添加
              </Button9>
            </Row9>}
        </Row9>
  )}
      {invite(s)}
      {!devices2.length && !groups.length && !read10(revealed) && !read10(inviteDraft) && note(s.host.running ? "尚未配对工作机" : "启动中心后可以添加。")}
      {groups.map((g) => branch(s, g, members.get(g.id)))}
      {groups.length ? ungrouped.length > 0 && branch(s, null, ungrouped) : ungrouped.map((d) => deviceRow(s, d))}
    </Stack9>;
}
function content(s) {
  const at = read10(view);
  if (at.at === "settings") return settingsPage(s);
  if (at.at === "newGroup") return newGroupPage(s);
  if (at.at === "group" || at.at === "access" && at.group) {
    const group = s.host.groups.find((g) => g.id === at.id);
    if (group) return at.at === "group" ? groupPage(s, group) : accessPage(s, group, at.agent);
  }
  const device = at.at === "home" ? void 0 : s.host.devices.find((d) => d.id === at.id);
  if (device && at.at === "device") return devicePage(s, device);
  if (device && at.at === "access") return accessPage(s, device, at.agent);
  return <Stack9 gap="md">
      {s.host.running ? running(s) : start(s)}
      {(s.host.running || s.host.devices.length > 0 || s.host.groups.length > 0) && devices(s)}
      {diagnosticsButton()}
    </Stack9>;
}
function center(s) {
  return <Stack9 gap="md">
      {requests(s)}
      {content(s)}
    </Stack9>;
}

import {
  Badge as Badge6,
  Box as Box7,
  Button as Button10,
  Callout as Callout4,
  Collapsible as Collapsible4,
  Heading as Heading2,
  IconButton as IconButton4,
  Input as Input8,
  Progress as Progress4,
  read as read11,
  Row as Row10,
  Separator as Separator2,
  set as set11,
  Spinner as Spinner4,
  Stack as Stack10,
  Switch as Switch4,
  Text as Text8
} from "orca";
var displayName2 = (c) => c.title || c.alias || c.host || "中心";
var originalName2 = (c) => c.alias && c.host && c.alias !== c.host ? c.host : "";
var forgetKey = (id) => "forget:" + id;
var removable = (c) => !!c.id && c.saved && (c.status === "offline" || c.status === "connecting" || c.status === "idle");
var forgetImpact = (c, online) => "从本机移除「" + displayName2(c) + "」的配对。" + (online ? "" : "无需连接中心。") + "再次使用需要重新配对。" + (c.chats ? "聊天记录仍留在这台电脑上，不需要的话请先清除。" : "");
function removeButton(c) {
  const id = c.id;
  if (!id || !removable(c)) return null;
  return <IconButton4
    icon="delete"
    size="sm"
    variant="ghost"
    label={"移除「" + displayName2(c) + "」"}
    tooltip="从此电脑移除这个中心"
    disabled={locked()}
    onPress={() => set11(confirm, forgetKey(id))}
  />;
}
function confirmRemoval(c) {
  const centerId = c.id;
  if (!centerId || !removable(c)) return null;
  return confirming(
    forgetKey(centerId),
    "移除中心",
    forgetImpact(c, false),
    () => act({ type: "forget", centerId, offlineOnly: true })
  );
}
function centerAction(s) {
  const id = selectedCenterId(s);
  return id ? { centerId: id } : {};
}
function pair(s) {
  const text = read11(invitation).trim();
  const name = localName(s).trim();
  const ready2 = !!text && !!name && !busy();
  const submit = async () => {
    if (!ready2) return;
    if (await act({ type: "pair", invitation: text, name })) {
      set11(invitation, "");
      set11(addingCenter, false);
    }
  };
  return <Stack10 gap="sm">
      {withHelp(
    "配对",
    "在中心的「工作机」旁点「添加」，把邀请粘贴到这里。",
    <Text8 weight="semibold">连接你的中心</Text8>
  )}
      <Input8
    type="password"
    maxLength={1024}
    label="一次性邀请"
    value={read11(invitation)}
    onChange={(v) => set11(invitation, v)}
    onSubmit={submit}
    disabled={busy()}
  />
      {nameInput(s)}
      <Button10 icon="link" variant="solid" tone="accent" disabled={!ready2} onPress={submit}>
        连接
      </Button10>
    </Stack10>;
}
function status(s) {
  switch (s.client.status) {
    case "pending":
      return ["待确认", "warning"];
    case "connecting":
      return ["连接中", "neutral"];
    case "online":
      break;
    default:
      return ["已断开", "neutral"];
  }
  if (s.nativeCommands?.pi === "changed") return ["未接入", "warning"];
  if (s.sessions.some((x) => x.centerId === s.client.id && (x.status !== "ready" || x.approval)))
    return ["使用中", "success"];
  if (s.client.configuring || !s.client.agents) return ["同步中", "neutral"];
  return s.native.status === "armed" ? ["已就绪", "success"] : ["未接入", "warning"];
}
function linkStatus(c) {
  switch (c.status) {
    case "pending":
      return ["待确认", "warning"];
    case "connecting":
      return ["连接中", "neutral"];
    case "online":
      return ["已连接", "success"];
    default:
      return ["已断开", "neutral"];
  }
}
var modelHelp = "新建 Pi Chat，选择带 🔗 的模型。";
var providers = (s) => (s.native.providers ?? []).map((id) => agentNames[id]).join("、");
function header(s) {
  const single = centersOf(s).length === 1;
  const [label, tone] = status(s);
  const name = displayName2(s.client);
  const original = originalName2(s.client);
  const opened = read11(addingCenter);
  const compact = s.sessions.length > 0 && s.client.status === "online" && s.nativeCommands?.pi !== "changed" && s.native.status === "armed" && !!s.client.agents?.length;
  const bar = <Box7 direction="row" align="center" gap="xs">
      <Box7 grow minWidth={0} direction="row" align="center" gap="xs">
        <Text8 weight="semibold" truncate>
          {name}
        </Text8>
        <Badge6 tone={tone}>{label}</Badge6>
      </Box7>
      <Row10 gap="none">
        {single && removeButton(s.client)}
        <IconButton4
    size="sm"
    variant="ghost"
    icon={opened ? "close" : "add"}
    label={opened ? "收起添加中心" : "添加中心"}
    disabled={busy()}
    onPress={() => set11(addingCenter, !opened)}
  />
        {refreshButton()}
      </Row10>
    </Box7>;
  return <Stack10 gap="xs">
      {compact ? withHelp("模型使用", [providers(s), modelHelp].filter(Boolean).join("。"), bar) : bar}
      {original && note("原名 " + original)}
      {single && confirmRemoval(s.client)}
    </Stack10>;
}
function centerList(s) {
  const list = centersOf(s);
  if (list.length <= 1) return null;
  const currentId = selectedCenterId(s);
  return <Stack10 gap="xs">
      <Text8 size="sm" weight="semibold">
        我的中心
      </Text8>
      <Stack10 gap="none">
        {list.map((c, index) => {
    const name = displayName2(c);
    const original = originalName2(c);
    const selected2 = c.id ? c.id === currentId : c === s.client;
    const [label, tone] = selected2 ? status(s) : linkStatus(c);
    return <Stack10 key={c.id || "center-" + index} gap="xs">
              {entry(
      c.id || "center-" + index,
      name,
      !selected2 && c.id ? () => act({ type: "selectCenter", id: c.id }) : void 0,
      <Row10 gap="xs" align="center">
                  <Badge6 tone={tone}>{label}</Badge6>
                  {removeButton(c)}
                </Row10>,
      original ? "原名 " + original : void 0
    )}
              {confirmRemoval(c)}
            </Stack10>;
  })}
      </Stack10>
    </Stack10>;
}
function connecting(s) {
  const pending = s.client.status === "pending";
  return <Stack10 gap="sm">
      {pending ? <Stack10 gap="xs">
          <Heading2>{s.client.code}</Heading2>
          {note("中心显示相同号码时，在中心点「允许」。")}
        </Stack10> : <Spinner4 label="正在连接中心" />}
      <Row10>
        <Button10
    size="sm"
    variant="outline"
    disabled={busy()}
    onPress={() => act({ type: "disconnect", ...centerAction(s) })}
  >
          取消连接
        </Button10>
      </Row10>
    </Stack10>;
}
function commands(s) {
  const changed = ["pi", "codex", "cursor", "antigravity"].filter(
    (id) => s.nativeCommands?.[id] === "changed"
  );
  return changed.map((target) => {
    const takeover = target === "pi" && s.client.status === "online";
    return <Callout4 key={target} tone="warning" title={agentNames[target] + " 的启动命令被手动改过"}>
        <Stack10 gap="xs">
          <Text8 size="xs">
            {takeover ? "Pi Chat 正在使用本机账号，不经过中心。" : "没有自动还原，以免覆盖你的修改。"}
          </Text8>
          <Row10>
            <Button10
      size="sm"
      variant="outline"
      disabled={locked() || installing(s)}
      onPress={() => act({ type: "keepCommand", target })}
    >
              {takeover ? "重新接入中心" : "保留现值"}
            </Button10>
          </Row10>
        </Stack10>
      </Callout4>;
  });
}
function showProjectAccess(s) {
  return s.client.status === "online" && s.nativeCommands?.pi !== "changed" && !!s.native.grantId && !!s.workspace && s.workspace.path === s.native.path;
}
function permission(s) {
  const { grantId, fullAccess } = s.native;
  if (!grantId || !showProjectAccess(s)) return null;
  const key = "full/" + grantId;
  const project = "「" + s.workspace?.name + "」";
  const change = (full) => act({ type: "setFullAccess", grantId, fullAccess: full });
  return <Stack10 gap="xs">
      <Switch4
    label={(centersOf(s).length > 1 ? displayName2(s.client) + " · " : "") + project + "完全访问"}
    checked={fullAccess}
    disabled={installing(s) || read11(revoking) || !fullAccess && busy()}
    onChange={(full) => {
      if (full === fullAccess) return;
      if (!full) return change(false);
      set11(confirm, key);
    }}
  />
      {confirming(
    key,
    "开启完全访问",
    "在" + project + "中，所选中心的直连模型可以用你的身份执行命令、改动项目外的文件和联网，不再询问。中转模型仍逐次审批。确认后立即生效，不打断正在运行的任务。重启后仍有效。",
    () => change(true)
  )}
    </Stack10>;
}
function compactionText({ elapsedSeconds, timeoutSeconds }) {
  if (timeoutSeconds === void 0) return "已等待 " + elapsedSeconds + " 秒";
  const limit2 = timeoutSeconds % 60 === 0 ? timeoutSeconds / 60 + " 分钟" : timeoutSeconds + " 秒";
  if (elapsedSeconds >= timeoutSeconds) return "已等待 " + limit2 + "，等待中心确认结果";
  return "已等待 " + elapsedSeconds + " 秒 · 最长 " + limit2;
}
function responseWaitText({
  elapsedSeconds,
  attempt,
  maxAttempts
}) {
  const parts2 = ["已等待 " + elapsedSeconds + " 秒"];
  if (attempt !== void 0) {
    parts2.push("第 " + attempt + " 次重试");
    if (maxAttempts !== void 0) parts2.push("最多 " + maxAttempts + " 次");
  }
  return parts2.join(" · ");
}
function sessionPermission(s, session2) {
  const { id, access: access2, fullAccess, centerId, approval: approval2 } = session2;
  if (!access2) return fullAccess ? note("完全访问") : null;
  if (access2 === "relay") return note("中转 · 逐次审批");
  if (access2 === "project") {
    const here = centerId === s.client.id && session2.path === s.native.path && s.native.fullAccess && showProjectAccess(s);
    return here ? null : note("项目完全访问");
  }
  if (access2 === "session")
    return <Button10
      size="xs"
      variant="ghost"
      tone="warning"
      tooltip="撤销本会话完全访问，正在以完全访问运行的任务会停止"
      disabled={installing(s) || read11(revoking)}
      onPress={() => act({ type: "setSessionAccess", id, fullAccess: false })}
    >
        撤销会话授权
      </Button10>;
  if (fullAccess) return note("已撤销，本轮仍有完全访问权限", "warning");
  if (approval2) return null;
  const online = centerId ? centersOf(s).some((c) => c.id === centerId && c.status === "online") : s.client.status === "online";
  if (!online || installing(s)) return note("逐次审批");
  return <Button10
    size="xs"
    variant="ghost"
    tooltip="当前逐次审批。开启完全访问，仅限本会话"
    disabled={locked()}
    onPress={() => set11(confirm, sessionAccessKey(id))}
  >
      会话授权
    </Button10>;
}
function keepVisible({ access: access2, fullAccess }) {
  return access2 === "session" || fullAccess && (!access2 || access2 === "ask");
}
function activity(s, session2) {
  const { id, agent, model, label, effort, project, center: center2, centerId } = session2;
  const { status: status2, approval: approval2, waitSeconds, compaction, responseWait } = session2;
  const running2 = status2 === "busy";
  const idle = status2 === "ready" && !approval2;
  const showCenter = centersOf(s).length > 1 || centerId !== s.client.id;
  const place = [project, showCenter && center2].filter(Boolean).join(" · ");
  const pinned = idle && keepVisible(session2);
  const waiting2 = running2 && !approval2 && !compaction && !waitSeconds && responseWait;
  const queued = running2 && !approval2 && !compaction && !!waitSeconds;
  const access2 = sessionPermission(s, session2);
  return <Box7
    key={id}
    background={idle ? "none" : "muted"}
    padding={idle ? "none" : "sm"}
    radius="md"
    gap="xs"
  >
      <Row10 justify="between" align="center" gap="xs" wrap>
        <Text8 size="sm" weight="semibold">
          {pinned ? place + " · 空闲" : place}
        </Text8>
        {idle ? access2 : <Row10 gap="xs" align="center">
            {approval2 ? <Text8 size="sm" tone="warning">
                等你确认
              </Text8> : <Spinner4
    label={!running2 ? "正在接入" : compaction ? "正在压缩上下文" : queued ? "排队中 · " + waitSeconds + " 秒" : waiting2 ? waiting2.phase === "retrying" ? "正在重试" : "正在等待模型响应" : "正在处理"}
  />}
            {running2 && <Button10
    icon="stop"
    variant="outline"
    size="sm"
    disabled={locked()}
    onPress={() => act({ type: "cancel", id })}
  >
                {queued ? "取消排队" : "停止"}
              </Button10>}
          </Row10>}
      </Row10>
      <Row10 justify="between" align="center" gap="xs" wrap>
        {note([agentNames[agent], label || model, effort].filter(Boolean).join(" · "))}
        {!idle && access2}
      </Row10>
      {running2 && compaction && !approval2 && note(compactionText(compaction))}
      {waiting2 && note(responseWaitText(waiting2))}
      {session2.access === "ask" && !approval2 && confirming(
    sessionAccessKey(id),
    "开启本会话完全访问",
    "仅限「" + place + "」的这次会话。直连模型可以用你的身份执行命令、改动项目外的文件和联网，不再询问。确认后立即生效，不打断正在运行的任务。关闭或断开后失效。",
    () => act({ type: "setSessionAccess", id, fullAccess: true })
  )}
    </Box7>;
}
function sessions(s) {
  if (!s.sessions.length) return null;
  const active = [];
  const granted = [];
  const idle = [];
  for (const session2 of s.sessions) {
    if (session2.status !== "ready" || session2.approval) active.push(session2);
    else if (keepVisible(session2)) granted.push(session2);
    else idle.push(session2);
  }
  const expanded = read11(idleExpanded);
  return <Stack10 gap="sm">
      {active.map((x) => activity(s, x))}
      {granted.map((x) => activity(s, x))}
      {idle.length > 0 && <Collapsible4
    title={(granted.length ? "其他空闲会话 · " : "空闲会话 · ") + idle.length}
    open={expanded}
    onChange={(open2) => {
      if (!open2 && idle.some((x) => read11(confirm) === sessionAccessKey(x.id))) set11(confirm, "");
      set11(idleExpanded, open2);
    }}
  >
          {expanded && <Stack10 gap="sm">{idle.map((x) => activity(s, x))}</Stack10>}
        </Collapsible4>}
    </Stack10>;
}
function ready(s) {
  const available = s.native.providers ?? [];
  const missing = s.client.agents?.filter((id) => !available.includes(id) || s.client.catalogErrors?.[id]) ?? [];
  if (s.sessions.length && !s.client.hasRelays && !s.client.canRelay && !missing.length) return null;
  return <Stack10 gap="xs">
      {!s.sessions.length && withHelp("模型使用", modelHelp, note(providers(s)))}
      {s.client.hasRelays && note(
    "标为「中转」的模型会经另一台中心处理。两台中心均可见对话和工具数据，命令和修改始终在本机逐次审批。",
    "warning"
  )}
      {s.client.canRelay && withHelp("二次分享", "可在「中心」页给其他工作机勾选直连模型。", note("此中心已允许二次分享。"))}
      {missing.map(
    (id) => note(
      agentNames[id] + (available.includes(id) ? " 本次同步失败，暂用原目录。" : " 暂不可用。") + (s.client.catalogErrors?.[id] ?? "请稍后刷新模型。"),
      "warning"
    )
  )}
    </Stack10>;
}
function session(s) {
  if (s.nativeCommands?.pi === "changed") return null;
  if (!s.client.agents) return <Spinner4 label="正在读取设备权限" />;
  if (!s.client.agents.length) return note("中心还没有为这台电脑开放模型，请在中心的设备页里选择。");
  if (s.native.status === "armed") return ready(s);
  return s.client.configuring ? <Spinner4 label="正在同步中心模型" /> : note("中心模型暂不可用，会自动重试。");
}
function updating(s) {
  const u = s.updates;
  if (u.status === "idle") return null;
  const git = u.source === "git";
  if (u.status === "downloading")
    return git ? note("正在核对插件 " + u.offered + " 的版本。") : <Progress4 label={"正在下载插件 " + u.offered} value={u.percent} />;
  if (u.status === "installing")
    return <Spinner4 label={git ? "Orca 正在从 GitHub 更新插件" : "正在更新插件"} />;
  if (u.status === "ready") return note("插件 " + u.offered + " 会在空闲时安装。");
  return note("插件更新失败。" + (u.message || "请在中心重试。"), "warning");
}
function ownUsage(s) {
  const data2 = s.client.usage;
  if (data2 === void 0)
    return s.client.id && s.client.status === "online" && s.client.agents ? note("尚未收到本机用量。请确认中心支持用量同步。") : null;
  if (data2 === "off") return null;
  if (data2 === "error") return note("暂时无法读取本机用量。", "warning");
  const opened = read11(workUsage);
  const { today } = data2;
  return <Stack10 gap="none">
      <Collapsible4 title="我的用量" open={opened} onChange={(v) => set11(workUsage, v)}>
        {opened && usagePanel(data2, null)}
      </Collapsible4>
      {
    /* 折叠标题的 description 只显示一行。按项换行，避免窄栏截掉估价或拦截次数。 */
  }
      {!opened && <Row10 justify="between" gap="xs" wrap>
          {note(today.turns ? "今日 " + today.turns + " 轮" : "今日未使用")}
          {today.turns > 0 && note(tokens(today))}
          {today.turns > 0 && note(usagePrice(today))}
          {today.blocked > 0 && note("拦截 " + today.blocked + " 次", "warning")}
        </Row10>}
    </Stack10>;
}
function options(s) {
  const online = s.client.status === "online";
  const opened = read11(workMore);
  const id = selectedCenterId(s);
  return <Collapsible4 title="更多" open={opened} onChange={(v) => set11(workMore, v)}>
      {opened && <Stack10 gap="sm">
          {s.client.usage === "off" && note("中心已关闭用量统计。")}
          {id && <Stack10 gap="xs">
              <Text8 size="sm" weight="medium">
                中心备注
              </Text8>
              {aliasField({
    kind: "center",
    id,
    current: s.client.alias,
    original: s.client.host || "中心"
  })}
            </Stack10>}
          {!!s.client.chats && <Stack10 gap="xs">
              {withHelp(
    "聊天记录",
    "可在 Pi 的历史会话里继续。",
    note("保存了 " + s.client.chats + " 份聊天记录。")
  )}
              {guarded(
    "clearHistory",
    "清除聊天记录",
    "删除这台电脑上的聊天记录，以及所有已配对中心为它保存的 Codex 会话。清除后不能恢复。",
    { type: "clearHistory" }
  )}
            </Stack10>}
          {guarded(
    "forget",
    "移除中心",
    forgetImpact(s.client, online),
    { type: "forget", ...centerAction(s) },
    {
      beside: online && <Button10
        size="sm"
        variant="outline"
        disabled={busy()}
        onPress={() => act({ type: "disconnect", ...centerAction(s) })}
      >
                  断开连接
                </Button10>
    }
  )}
          {withHelp("本机设置", "手动断开最后一个中心或停用插件后，Pi 恢复本机设置。", note(s.name))}
        </Stack10>}
    </Collapsible4>;
}
function work(s) {
  const list = centersOf(s);
  const { status: link, saved } = s.client;
  if (!list.length && !saved && (link === "idle" || link === "offline"))
    return <Stack10 gap="sm">
        {commands(s)}
        {pair(s)}
        {diagnosticsButton()}
      </Stack10>;
  const online = link === "online";
  const adding2 = read11(addingCenter);
  return <Stack10 gap="sm">
      {header(s)}
      {adding2 && <Box7 background="muted" padding="sm" radius="md" gap="xs">
          {pair(s)}
          <Row10>
            <Button10
    size="sm"
    variant="ghost"
    disabled={busy()}
    onPress={() => {
      set11(addingCenter, false);
      set11(invitation, "");
    }}
  >
              取消
            </Button10>
          </Row10>
        </Box7>}
      {(link === "pending" || link === "connecting") && connecting(s)}
      {(link === "offline" || link === "idle") && <Button10
    icon="link"
    variant="solid"
    tone="accent"
    disabled={busy()}
    onPress={() => act({ type: "reconnect", ...centerAction(s) })}
  >
          重新连接
        </Button10>}
      {commands(s)}
      {sessions(s)}
      {s.sessions.length > 0 && <Separator2 />}
      {permission(s)}
      {online && session(s)}
      {centerList(s)}
      {ownUsage(s)}
      {updating(s)}
      {saved && link !== "pending" && <Stack10 gap="xs">
          <Separator2 />
          {options(s)}
        </Stack10>}
      {diagnosticsButton()}
    </Stack10>;
}

function setup(ctx) {
  ctx.subscriptions.push(plugin3.on("bridge.changed", receive));
  void plugin3.request("bridge.state").then((s) => {
    if (ctx.signal.aborted) return;
    receive(s);
    if (read12(page) === "center") return discover(ctx);
  }).catch((error2) => {
    if (!ctx.signal.aborted) report(error2);
  });
}
function Panel() {
  const s = read12(current);
  const at = read12(page);
  const diagnostics = read12(diagOpen);
  const error2 = read12(failure) || s?.error;
  const shown = !!error2 && !(s?.runtime.status === "error" && error2 === s.runtime.message);
  return <Stack11 gap="sm">
      {s?.updates.current ? <Row11 justify="end">{note("本机插件 v" + s.updates.current)}</Row11> : null}
      {s && approvals(s)}
      {shown && <Callout5 tone="danger" icon="error">
          <Stack11 gap="xs">
            <Text9 size="sm">{error2.slice(0, 2e3)}</Text9>
            {s && <Row11>
                <Button11
    variant="ghost"
    size="sm"
    disabled={busy()}
    onPress={() => act({ type: "clearError" })}
  >
                  知道了
                </Button11>
              </Row11>}
          </Stack11>
        </Callout5>}
      {s && (at !== "runtimes" || diagnostics || !s.cli?.items.some((item) => item.id === "codex")) && preparation(s)}
      {!s ? !error2 && <Spinner5 label="读取设备状态" /> : diagnostics ? diagnosticsPage(s) : <Tabs2
    label="使用方式"
    value={at}
    onChange={(v) => open(v === "center" || v === "runtimes" ? v : "work")}
  >
          <Tab2 value="work" label="工作机">
            {at === "work" && work(s)}
          </Tab2>
          <Tab2
    value="center"
    label={"中心" + (s.host.pending.length ? " · " + s.host.pending.length : "")}
  >
            {at === "center" && center(s)}
          </Tab2>
          {s.cli && <Tab2 value="runtimes" label="运行环境">
              {at === "runtimes" && runtimes(s)}
            </Tab2>}
        </Tabs2>}
    </Stack11>;
}
export {
  Panel as default,
  setup
};
