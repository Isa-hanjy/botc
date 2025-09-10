import React, { useEffect, useMemo, useRef, useState } from "react";
import { createClient, SupabaseClient } from "@supabase/supabase-js";

/**
 * Blood on the Clocktower — H5 成局预测（Supabase 实时 + 可分享链接 + 默认房间=今天）
 *
 * 修复：
 * - 之前的 useEffect 末尾缺少括号/大括号，并且存在占位注释“中间代码保持不变”，导致语法错误。
 * - 现已补全 try/catch 与依赖数组 `}, [room]);`，并提供完整组件代码，无未闭合 JSX。
 *
 * 新增：
 * - 默认房间名根据 Asia/Singapore 时区的“今天”生成（YYYY-MM-DD），若 URL 未传 room，会写回地址栏。
 * - 复制/打开编辑/只读链接时生成**可直接打开**的绝对链接（优先 VITE_PUBLIC_BASE_URL / window.__PUBLIC_BASE_URL__）。
 * - 保留 Supabase 实时同步 + 本地存储回退；测试面板含 11 条用例。
 */

// ===================== 常量与工具 =====================
const DEFAULT_SLOTS = ["19:30", "20:00", "20:30", "21:00"]; // 可按需增减

const STATUS_LABELS = { yes: "来", maybe: "不确定", no: "来不了" } as const;
const STATUS_P_DEFAULT: Record<keyof typeof STATUS_LABELS, number> = {
    yes: 0.9,
    maybe: 0.5,
    no: 0,
};

function timeToMinutes(t: string) {
    const [h, m] = t.split(":").map(Number);
    return h * 60 + m;
}
function minutesToTime(mins: number) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}
function clamp(n: number, a: number, b: number) { return Math.max(a, Math.min(b, n)); }

// —— 生成可直接打开的绝对 URL ——
function getBaseUrl() {
    const envUrl = (import.meta as any)?.env?.VITE_PUBLIC_BASE_URL || (window as any).__PUBLIC_BASE_URL__;
    if (envUrl) return String(envUrl).replace(/\/$/, "");
    if (typeof window !== "undefined" && window.location?.origin && !window.location.origin.startsWith("about")) {
        return window.location.origin;
    }
    try {
        const ref = document.referrer ? new URL(document.referrer).origin : "";
        if (ref) return ref;
    } catch (error) {
        console.error(error);
    }
    return ""; // 预览环境回退为空，生成相对链接
}

// —— 取得指定时区的“今天”字符串（YYYY-MM-DD），用于默认房间名
function getTodayInTZ(tz: string) {
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    return fmt.format(new Date()); // en-CA -> YYYY-MM-DD
}

// ===================== 概率计算 =====================
function poissonBinomialProbGE(ps: number[], k: number) {
    const n = ps.length;
    if (k <= 0) return 1;
    if (k > n) return 0;
    let dp = new Array(n + 1).fill(0);
    dp[0] = 1;
    for (const p of ps) {
        for (let j = n; j >= 0; j--) {
            dp[j] = dp[j] * (1 - p) + (j > 0 ? dp[j - 1] * p : 0);
        }
    }
    let sum = 0;
    for (let j = k; j <= n; j++) sum += dp[j];
    return sum;
}
function normalApproxProbGE(ps: number[], k: number) {
    if (ps.length === 0) return 0;
    const mu = ps.reduce((a, p) => a + p, 0);
    const variance = ps.reduce((a, p) => a + p * (1 - p), 0);
    const sigma = Math.sqrt(Math.max(variance, 1e-9));
    const z = (k - 0.5 - mu) / sigma;
    const Phi = (z: number) => 0.5 * (1 + erf(z / Math.SQRT2));
    return 1 - Phi(z);
}
function erf(x: number) {
    const sign = Math.sign(x);
    x = Math.abs(x);
    const a1 = 0.254829592,
        a2 = -0.284496736,
        a3 = 1.421413741,
        a4 = -1.453152027,
        a5 = 1.061405429,
        p = 0.3275911;
    const t = 1 / (1 + p * x);
    const y = 1 - (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t) * Math.exp(-x * x);
    return sign * y;
}

// ===================== 数据模型 =====================
export type Intent = {
    id: string; // uuid
    room: string; // 房间
    name: string;
    status: keyof typeof STATUS_LABELS; // yes | maybe | no
    earliest: string; // "19:30"
    latest: string;   // "21:00"
    updatedAt: number;
};

// ===================== Supabase 客户端（可选） =====================
function getSupabase(): SupabaseClient | null {
    const url = (import.meta as any)?.env?.VITE_SUPABASE_URL || (window as any).__SUPABASE_URL__;
    const key = (import.meta as any)?.env?.VITE_SUPABASE_ANON_KEY || (window as any).__SUPABASE_ANON__;
    if (!url || !key) return null;
    try { return createClient(url, key, { auth: { persistSession: false } }); } catch (error) { console.error(error); return null; }
}

// ===================== 本地存储回退 =====================
const LS_KEY = "botc_intents_v1";
function loadIntentsLocal(room: string): Intent[] {
    try {
        const raw = localStorage.getItem(LS_KEY);
        if (!raw) return [];
        const arr = JSON.parse(raw);
        return Array.isArray(arr) ? (arr as Intent[]).filter(x => x.room === room) : [];
    } catch (error) { console.error(error); return []; }
}
function saveIntentsLocal(intents: Intent[]) {
    localStorage.setItem(LS_KEY, JSON.stringify(intents));
}

// ===================== 主组件 =====================
export default function App() {
    // 视图/房间
    const params = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '');
    const isPublicView = params.get('view') === 'public';
    const initialRoomParam = params.get('room');
    const [room, setRoom] = useState(initialRoomParam || getTodayInTZ('Asia/Singapore'));

    // 核心状态
    const [intents, setIntents] = useState<Intent[]>([]);
    const [allIntentsCache, setAllIntentsCache] = useState<Intent[]>([]); // 仅供回退模式写回
    const [slots, setSlots] = useState<string[]>(DEFAULT_SLOTS);
    const [minPlayers, setMinPlayers] = useState(9);
    const [pYes, setPYes] = useState(STATUS_P_DEFAULT.yes);
    const [pMaybe, setPMaybe] = useState(STATUS_P_DEFAULT.maybe);
    const [thresholds, setThresholds] = useState({ t1: 0.7, t2: 0.9 });

    // Supabase 客户端与订阅
    const supabaseRef = useRef<SupabaseClient | null>(getSupabase());
    const subRef = useRef<any>(null);

    // 若 URL 未带 room 参数，则把默认房间写回地址栏，便于分享
    useEffect(() => {
        if (typeof window === 'undefined') return;
        try {
            const u = new URL(window.location.href);
            if (!u.searchParams.get('room') && room) {
                u.searchParams.set('room', room);
                window.history.replaceState({}, '', u.toString());
            }
        } catch (error) {
            console.error(error);
        }
    }, [room]);

    // 初次加载：拉取数据（Supabase 优先，否则本地）
    useEffect(() => {
        let mounted = true;
        (async () => {
            if (supabaseRef.current) {
                const { data, error } = await supabaseRef.current
                    .from('intents')
                    .select('*')
                    .eq('room', room)
                    .order('updated_at', { ascending: false });
                if (!mounted) return;
                if (!error && data) {
                    const list: Intent[] = data.map((r: any) => ({
                        id: r.id,
                        room: r.room,
                        name: r.name,
                        status: r.status,
                        earliest: r.earliest,
                        latest: r.latest,
                        updatedAt: Number(r.updated_at) || Date.now(),
                    }));
                    setIntents(list);
                }
            } else {
                const ls = loadIntentsLocal(room);
                setIntents(ls);
                try {
                    const all = JSON.parse(localStorage.getItem(LS_KEY) || '[]');
                    setAllIntentsCache(Array.isArray(all) ? all : []);
                } catch (error) { console.error(error); setAllIntentsCache([]); }
            }
        })();
        return () => { mounted = false; };
    }, [room]);

    // Realtime 订阅（Supabase）
    useEffect(() => {
        if (!supabaseRef.current) return;
        if (subRef.current) { try { supabaseRef.current.removeChannel(subRef.current); } catch (error) { console.error(error); } }
        const channel = (supabaseRef.current as any).channel(`intents-room-${room}`)
            .on('postgres_changes', { event: '*', schema: 'public', table: 'intents', filter: `room=eq.${room}` }, (payload: any) => {
                const r = payload.new || payload.old;
                setIntents((prev) => {
                    if (payload.eventType === 'DELETE') return prev.filter(x => x.id !== r.id);
                    const next: Intent = {
                        id: r.id,
                        room: r.room,
                        name: r.name,
                        status: r.status,
                        earliest: r.earliest,
                        latest: r.latest,
                        updatedAt: Number(r.updated_at) || Date.now(),
                    };
                    const idx = prev.findIndex(x => x.id === next.id);
                    if (idx >= 0) { const copy = [...prev]; copy[idx] = next; return copy; }
                    return [next, ...prev];
                });
            })
            .subscribe();
        subRef.current = channel;
        return () => { if (subRef.current) supabaseRef.current?.removeChannel(subRef.current); };
    }, [room]);

    // 本地存储回写（仅回退模式）
    useEffect(() => {
        if (!supabaseRef.current) {
            const merged = mergeIntentsForLocal(allIntentsCache, intents, room);
            saveIntentsLocal(merged);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [intents]);

    function mergeIntentsForLocal(all: Intent[], roomList: Intent[], room: string) {
        const other = all.filter(x => x.room !== room);
        return [...other, ...roomList];
    }

    // 统计
    const statsBySlot = useMemo(() => {
        return slots.map((slot) => {
            const t = timeToMinutes(slot);
            const ps = intents
                .filter((x) => x.status !== 'no' && timeToMinutes(x.earliest) <= t && t <= timeToMinutes(x.latest))
                .map((x) => (x.status === 'yes' ? pYes : pMaybe));
            const n = ps.length;
            const mu = ps.reduce((a, b) => a + b, 0);
            const variance = ps.reduce((a, p) => a + p * (1 - p), 0);
            const probExact = poissonBinomialProbGE(ps, minPlayers);
            const probApprox = normalApproxProbGE(ps, minPlayers);
            return { slot, n, mu, variance, ps, probExact, probApprox };
        });
    }, [slots, intents, pYes, pMaybe, minPlayers]);

    const suggested = useMemo(() => {
        const sorted = [...statsBySlot].sort((a, b) => b.probExact - a.probExact);
        return sorted[0];
    }, [statsBySlot]);

    // CRUD：优先 Supabase，否则本地
    async function upsertIntent(next: Omit<Intent, "id" | "updatedAt" | "room"> & Partial<Pick<Intent, "id">>) {
        const id = next.id ?? (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : String(Math.random()));
        const now = Date.now();
        if (supabaseRef.current) {
            const row = { id, room, name: next.name, status: next.status, earliest: next.earliest, latest: next.latest, updated_at: now };
            const { error } = await supabaseRef.current.from('intents').upsert(row).select('id');
            if (error) alert('保存失败：' + error.message);
        } else {
            setIntents((prev) => {
                const it: Intent = { id, room, updatedAt: now, ...next } as Intent;
                const idx = prev.findIndex((x) => x.id === id || x.name.trim() === next.name.trim());
                if (idx >= 0) { const copy = [...prev]; copy[idx] = { ...copy[idx], ...it }; return copy; }
                return [...prev, it];
            });
        }
    }
    async function removeIntent(id: string) {
        if (supabaseRef.current) {
            const { error } = await supabaseRef.current.from('intents').delete().eq('id', id).eq('room', room);
            if (error) alert('删除失败：' + error.message);
        } else {
            setIntents((prev) => prev.filter((x) => x.id !== id));
        }
    }
    function addSlot() {
        const last = slots[slots.length - 1] || "20:00";
        const mins = timeToMinutes(last) + 30;
        setSlots((s) => [...s, minutesToTime(mins)]);
    }

    // 分享链接
    const shareUrls = useMemo(() => {
        const base = getBaseUrl();
        const path = "/"; // 若部署在子路径，修改此处
        const edit = base ? `${base}${path}?room=${encodeURIComponent(room)}` : `?room=${encodeURIComponent(room)}`;
        const pub = base ? `${base}${path}?room=${encodeURIComponent(room)}&view=public` : `?room=${encodeURIComponent(room)}&view=public`;
        return { base, edit, public: pub };
    }, [room]);

    return (
        <div className="min-h-screen bg-gray-50 text-gray-800">
            <header className="p-6 border-b bg-white sticky top-0 z-10">
                <div className="max-w-5xl mx-auto flex flex-col md:flex-row md:items-center md:justify-between gap-3">
                    <h1 className="text-2xl font-bold">血染钟楼 · 今晚成局预测</h1>
                    <div className="w-full md:w-auto">
                        <div className="flex items-center flex-wrap gap-2">
                            <label className="text-sm text-gray-600">房间</label>
                            <input className="px-3 py-2 border rounded-xl w-40" value={room} onChange={(e) => setRoom(e.target.value.trim() || getTodayInTZ('Asia/Singapore'))} disabled={isPublicView} />
                            {/* 只读链接：显示 + 复制 + 打开 */}
                            <div className="flex items-center gap-2">
                                <input readOnly className="px-3 py-2 border rounded-xl w-64" value={shareUrls.public} title="只读链接" />
                                <button className="px-3 py-2 rounded-xl border" onClick={() => { navigator.clipboard.writeText(shareUrls.public); alert('只读链接已复制'); }}>复制只读</button>
                                <a className="px-3 py-2 rounded-xl bg-black text-white" href={shareUrls.public} target="_blank" rel="noreferrer">打开只读</a>
                            </div>
                            {/* 编辑链接：显示 + 复制 + 打开 */}
                            <div className="flex items-center gap-2">
                                <input readOnly className="px-3 py-2 border rounded-xl w-64" value={shareUrls.edit} title="编辑链接" />
                                <button className="px-3 py-2 rounded-xl border" onClick={() => { navigator.clipboard.writeText(shareUrls.edit); alert('编辑链接已复制'); }}>复制编辑</button>
                                <a className="px-3 py-2 rounded-xl border" href={shareUrls.edit} target="_blank" rel="noreferrer">打开编辑</a>
                            </div>
                        </div>
                        {/* 若未配置基址，给出提示 */}
                        {(!shareUrls.base) && (
                            <div className="mt-2 text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-xl p-2">
                                当前处于预览环境，生成的链接是相对路径（以 <code>?</code> 开头）。部署后请设置 <b>VITE_PUBLIC_BASE_URL</b> 或在页面里注入 <b>window.__PUBLIC_BASE_URL__</b> 为你的站点域名，这样复制的就是可直接打开的绝对链接。
                            </div>
                        )}
                    </div>
                </div>
            </header>

            <main className="max-w-5xl mx-auto p-6 space-y-8">
                {/* 建议卡片 & 时间表 */}
                <section className="grid md:grid-cols-2 gap-6">
                    <div className="bg-white rounded-2xl shadow p-5">
                        <h2 className="text-lg font-semibold mb-3">当前建议</h2>
                        {suggested ? (
                            <div className="space-y-2">
                                <div className="text-3xl font-bold">{suggested.slot} 开</div>
                                <div className="text-sm text-gray-600">可参与人数（期望）：<b>{suggested.mu.toFixed(1)}</b> / 报名可选人数：<b>{suggested.n}</b></div>
                                <div className="flex items-center gap-2 text-sm">概率：<Badge p={suggested.probExact} t1={thresholds.t1} t2={thresholds.t2} /> <span className="text-gray-400">(精确)</span></div>
                                <div className="text-sm text-gray-500">阈值：<b>{Math.round(thresholds.t1 * 100)}%</b> / <b>{Math.round(thresholds.t2 * 100)}%</b></div>
                                <div className="text-sm text-gray-500">最低人数要求：<b>{minPlayers}</b></div>
                            </div>
                        ) : (
                            <p className="text-gray-500">请先添加玩家或时间点。</p>
                        )}
                    </div>

                    <div className="bg-white rounded-2xl shadow p-5 overflow-x-auto">
                        <h2 className="text-lg font-semibold mb-3">时间点预测</h2>
                        <table className="w-full text-sm">
                            <thead>
                                <tr className="text-left text-gray-500">
                                    <th className="py-2">时间</th>
                                    <th className="py-2">可选人数</th>
                                    <th className="py-2">期望人数 μ</th>
                                    <th className="py-2">概率 P(≥{minPlayers})</th>
                                </tr>
                            </thead>
                            <tbody>
                                {statsBySlot.map((row) => (
                                    <tr key={row.slot} className={`border-t ${suggested?.slot === row.slot ? 'bg-green-50/50' : ''}`}>
                                        <td className="py-2 font-medium">{row.slot}</td>
                                        <td className="py-2">{row.n}</td>
                                        <td className="py-2">{row.mu.toFixed(2)}</td>
                                        <td className="py-2"><Badge p={row.probExact} t1={thresholds.t1} t2={thresholds.t2} /></td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </section>

                {/* 报名与设置 */}
                <section className="grid md:grid-cols-3 gap-6">
                    {!isPublicView && (
                        <div className="md:col-span-2 bg-white rounded-2xl shadow p-5">
                            <h2 className="text-lg font-semibold mb-4">今日报名</h2>
                            <IntentEditor onSave={upsertIntent} />
                            <IntentList intents={intents} onRemove={removeIntent} onEdit={(it) => upsertIntent(it)} isPublicView={isPublicView} />
                        </div>
                    )}

                    <div className="bg-white rounded-2xl shadow p-5">
                        <h2 className="text-lg font-semibold mb-4">参数设置</h2>
                        <div className="space-y-4 text-sm">
                            <div className="flex items-center justify-between gap-4">
                                <label className="text-gray-600">最低人数</label>
                                <input type="number" className="w-28 px-3 py-2 border rounded-xl" value={minPlayers} min={2} max={20}
                                    onChange={(e) => setMinPlayers(clamp(parseInt((e.target as HTMLInputElement).value || '9'), 2, 50))} />
                            </div>
                            <div className="flex items-center justify-between gap-4">
                                <label className="text-gray-600">P(来)</label>
                                <input type="number" step="0.05" className="w-28 px-3 py-2 border rounded-xl" value={pYes}
                                    onChange={(e) => setPYes(clamp(parseFloat((e.target as HTMLInputElement).value || '0.9'), 0, 1))} />
                            </div>
                            <div className="flex items-center justify-between gap-4">
                                <label className="text-gray-600">P(不确定)</label>
                                <input type="number" step="0.05" className="w-28 px-3 py-2 border rounded-xl" value={pMaybe}
                                    onChange={(e) => setPMaybe(clamp(parseFloat((e.target as HTMLInputElement).value || '0.5'), 0, 1))} />
                            </div>
                            <div className="flex items-center justify-between gap-4">
                                <label className="text-gray-600">阈值 1</label>
                                <input type="number" step="0.05" className="w-28 px-3 py-2 border rounded-xl" value={thresholds.t1}
                                    onChange={(e) => setThresholds((t) => ({ ...t, t1: clamp(parseFloat((e.target as HTMLInputElement).value || '0.7'), 0, 1) }))} />
                            </div>
                            <div className="flex items-center justify之间 gap-4">
                                <label className="text-gray-600">阈值 2</label>
                                <input type="number" step="0.05" className="w-28 px-3 py-2 border rounded-xl" value={thresholds.t2}
                                    onChange={(e) => setThresholds((t) => ({ ...t, t2: clamp(parseFloat((e.target as HTMLInputElement).value || '0.9'), 0, 1) }))} />
                            </div>

                            <div className="pt-2 border-t">
                                <h3 className="font-medium mb-2">时间点</h3>
                                <div className="flex flex-wrap gap-2 mb-2">
                                    {slots.map((s, i) => (
                                        <span key={i} className="px-3 py-1.5 rounded-xl bg-gray-100">{s}</span>
                                    ))}
                                </div>
                                {!isPublicView && (
                                    <div className="flex items-center gap-2">
                                        <button className="px-3 py-2 rounded-xl bg-gray-900 text-white" onClick={addSlot}>+ 添加 30 分后时间点</button>
                                        <button className="px-3 py-2 rounded-xl border" onClick={() => setSlots(DEFAULT_SLOTS)}>重置</button>
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>
                </section>

                {/* 免责声明/帮助 */}
                <section className="text-xs text-gray-500">
                    <p>概率计算使用 Poisson-Binomial 精确算法；建议根据历史到场率调整 P(来)/P(不确定)。Supabase 未配置时自动回退到本地存储。</p>
                </section>

                {/* 自检测试面板 */}
                <section className="pb-12">
                    <TestPanel />
                </section>
            </main>
        </div>
    );
}

// ===================== UI 小件 =====================
function Badge({ p, t1, t2 }: { p: number; t1: number; t2: number }) {
    const pct = Math.round(p * 100);
    const cls = p >= t2 ? 'bg-green-100 text-green-700' : p >= t1 ? 'bg-amber-100 text-amber-700' : 'bg-gray-100 text-gray-600';
    return <span className={`px-2 py-0.5 rounded-full text-xs ${cls}`}>{pct}%</span>;
}

// ===================== 子组件：报名编辑 =====================
function IntentEditor({ onSave }: { onSave: (it: any) => void }) {
    const [name, setName] = useState("");
    const [status, setStatus] = useState<Intent["status"]>("yes");
    const [earliest, setEarliest] = useState("19:30");
    const [latest, setLatest] = useState("21:00");

    function submit() {
        if (!name.trim()) { alert('请输入昵称'); return; }
        if (timeToMinutes(earliest) > timeToMinutes(latest)) { alert('最早到达不能晚于最晚等待'); return; }
        onSave({ name: name.trim(), status, earliest, latest });
        setName("");
    }

    return (
        <div className="bg-gray-50 rounded-2xl p-4 mb-4">
            <div className="grid md:grid-cols-5 gap-3 items-end">
                <div className="md:col-span-2">
                    <label className="block text-xs text-gray-500 mb-1">昵称</label>
                    <input value={name} onChange={(e) => setName(e.target.value)} placeholder="如：小李" className="w-full px-3 py-2 border rounded-xl" />
                </div>
                <div>
                    <label className="block text-xs text-gray-500 mb-1">意向</label>
                    <select value={status} onChange={(e) => setStatus(e.target.value as any)} className="w-full px-3 py-2 border rounded-xl">
                        <option value="yes">来</option>
                        <option value="maybe">不确定</option>
                        <option value="no">来不了</option>
                    </select>
                </div>
                <div>
                    <label className="block text-xs text-gray-500 mb-1">最早可到</label>
                    <input type="time" value={earliest} onChange={(e) => setEarliest(e.target.value)} className="w-full px-3 py-2 border rounded-xl" />
                </div>
                <div>
                    <label className="block text-xs text-gray-500 mb-1">最晚能等</label>
                    <input type="time" value={latest} onChange={(e) => setLatest(e.target.value)} className="w-full px-3 py-2 border rounded-xl" />
                </div>
            </div>
            <div className="mt-3 flex gap-2">
                <button className="px-4 py-2 rounded-xl bg-gray-900 text-white" onClick={submit}>提交/更新</button>
                <button className="px-4 py-2 rounded-xl border" onClick={() => { setName(""); setStatus('yes'); setEarliest('19:30'); setLatest('21:00'); }}>重置</button>
            </div>
        </div>
    );
}

// ===================== 子组件：报名列表（就地编辑） =====================
function IntentList({ intents, onRemove, onEdit, isPublicView }: { intents: Intent[], onRemove: (id: string) => void, onEdit: (it: Intent) => void, isPublicView: boolean }) {
    if (intents.length === 0) return <p className="text-sm text-gray-500">暂无报名。</p>;
    return (
        <div className="divide-y">
            {intents.sort((a, b) => b.updatedAt - a.updatedAt).map((it) => (
                <IntentRow key={it.id} it={it} onRemove={onRemove} onEdit={onEdit} disabled={isPublicView} />
            ))}
        </div>
    );
}

function IntentRow({ it, onRemove, onEdit, disabled }: { it: Intent, onRemove: (id: string) => void, onEdit: (it: Intent) => void, disabled: boolean }) {
    const [editing, setEditing] = useState(false);
    const [name, setName] = useState(it.name);
    const [status, setStatus] = useState<Intent["status"]>(it.status);
    const [earliest, setEarliest] = useState(it.earliest);
    const [latest, setLatest] = useState(it.latest);

    useEffect(() => { // 外部数据变化时同步
        setName(it.name);
        setStatus(it.status);
        setEarliest(it.earliest);
        setLatest(it.latest);
    }, [it.id, it.name, it.status, it.earliest, it.latest]);

    function save() {
        if (!name.trim()) { alert('请输入昵称'); return; }
        if (timeToMinutes(earliest) > timeToMinutes(latest)) { alert('最早到达不能晚于最晚等待'); return; }
        onEdit({ ...it, name: name.trim(), status, earliest, latest });
        setEditing(false);
    }

    return (
        <div className="py-3 flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
                {!editing ? (
                    <>
                        <div className="font-medium">
                            {it.name}
                            <span className={`text-xs ml-2 px-2 py-0.5 rounded-full ${it.status === 'yes' ? 'bg-green-100 text-green-700' : it.status === 'maybe' ? 'bg-amber-100 text-amber-700' : 'bg-gray-100 text-gray-600'
                                }`}>{STATUS_LABELS[it.status]}</span>
                        </div>
                        <div className="text-xs text-gray-500">{it.earliest} → {it.latest}</div>
                    </>
                ) : (
                    <div className="grid md:grid-cols-5 gap-3 items-end">
                        <div className="md:col-span-2">
                            <label className="block text-xs text-gray-500 mb-1">昵称</label>
                            <input className="w-full px-3 py-2 border rounded-xl" value={name} onChange={(e) => setName(e.target.value)} />
                        </div>
                        <div>
                            <label className="block text-xs text-gray-500 mb-1">意向</label>
                            <select className="w-full px-3 py-2 border rounded-xl" value={status} onChange={(e) => setStatus(e.target.value as Intent["status"])}>
                                <option value="yes">来</option>
                                <option value="maybe">不确定</option>
                                <option value="no">来不了</option>
                            </select>
                        </div>
                        <div>
                            <label className="block text-xs text-gray-500 mb-1">最早可到</label>
                            <input type="time" className="w-full px-3 py-2 border rounded-xl" value={earliest} onChange={(e) => setEarliest(e.target.value)} />
                        </div>
                        <div>
                            <label className="block text-xs text-gray-500 mb-1">最晚能等</label>
                            <input type="time" className="w-full px-3 py-2 border rounded-xl" value={latest} onChange={(e) => setLatest(e.target.value)} />
                        </div>
                    </div>
                )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
                {!disabled && (
                    editing ? (
                        <>
                            <button className="px-3 py-1.5 rounded-xl border" onClick={save}>保存</button>
                            <button className="px-3 py-1.5 rounded-xl border" onClick={() => setEditing(false)}>取消</button>
                        </>
                    ) : (
                        <button className="px-3 py-1.5 rounded-xl border" onClick={() => setEditing(true)}>编辑</button>
                    )
                )}
                {!disabled && (
                    <button className="px-3 py-1.5 rounded-xl border" onClick={() => onRemove(it.id)}>删除</button>
                )}
            </div>
        </div>
    );
}

// ===================== 自检：单元测试 =====================
function approxEqual(a: number, b: number, eps = 1e-6) { return Math.abs(a - b) <= eps; }

function runTests() {
    const cases: { name: string; pass: boolean; expected: number; got: number; note?: string }[] = [];

    // 1) 全确定：3 个人都来，要求 ≥2，一定能满足
    {
        const ps = [1, 1, 1];
        const got = poissonBinomialProbGE(ps, 2);
        const expected = 1;
        cases.push({ name: "All certain (3, k=2)", pass: approxEqual(got, expected), expected, got });
    }

    // 2) 两个 0.5，恰好两人都来概率 0.25（≥2 与恰好2等价）
    {
        const ps = [0.5, 0.5];
        const got = poissonBinomialProbGE(ps, 2);
        const expected = 0.25;
        cases.push({ name: "Two 0.5 (k=2) -> 0.25", pass: approxEqual(got, expected), expected, got });
    }

    // 3) 至少一人到：1 - ∏(1-p)
    {
        const ps = [0.2, 0.3, 0.4];
        const got = poissonBinomialProbGE(ps, 1);
        const expected = 1 - (1 - 0.2) * (1 - 0.3) * (1 - 0.4); // 0.664
        cases.push({ name: "At least one shows", pass: approxEqual(got, expected), expected, got });
    }

    // 4) 9 个 0.9，全员到 (≥9) 概率 0.9^9
    {
        const ps = new Array(9).fill(0.9);
        const got = poissonBinomialProbGE(ps, 9);
        const expected = Math.pow(0.9, 9);
        cases.push({ name: "Nine 0.9 (all)", pass: approxEqual(got, expected, 1e-9), expected, got });
    }

    // 5) Normal 近似与精确解差距（小样本）
    {
        const ps = [0.6, 0.7, 0.8, 0.5, 0.9, 0.55, 0.65, 0.75, 0.85];
        const exact = poissonBinomialProbGE(ps, 9);
        const approx = normalApproxProbGE(ps, 9);
        const pass = Math.abs(exact - approx) < 0.05;
        cases.push({ name: "Normal approx close (n=9, tol 0.05)", pass, expected: exact, got: approx, note: "|exact-approx|<0.05" });
    }

    // 6) 空集合 ps，k>0 应为 0
    {
        const ps: number[] = [];
        const got = poissonBinomialProbGE(ps, 1);
        const expected = 0;
        cases.push({ name: "Empty ps (k>0)", pass: approxEqual(got, expected), expected, got });
    }

    // 7) 任意 ps，k=0 应为 1（边界）
    {
        const ps = [0.1, 0.9, 0.3];
        const got = poissonBinomialProbGE(ps, 0);
        const expected = 1;
        cases.push({ name: "k=0 -> 1", pass: approxEqual(got, expected), expected, got });
    }

    // 8) k > n 应为 0（新增）
    {
        const ps = [0.8, 0.8];
        const got = poissonBinomialProbGE(ps, 3);
        const expected = 0;
        cases.push({ name: "k > n -> 0", pass: approxEqual(got, expected), expected, got });
    }

    // 9) 全 0 概率（新增）
    {
        const ps = [0, 0, 0];
        const got = poissonBinomialProbGE(ps, 1);
        const expected = 0;
        cases.push({ name: "All zeros -> 0 for k>0", pass: approxEqual(got, expected), expected, got });
    }

    // 10) 单调性：P(≥1) ≥ P(≥2)（新增）
    {
        const ps = [0.3, 0.4, 0.5];
        const p1 = poissonBinomialProbGE(ps, 1);
        const p2 = poissonBinomialProbGE(ps, 2);
        const diff = p1 - p2;
        const pass = diff >= -1e-12; // 容差
        cases.push({ name: "Monotonic: P>=1 >= P>=2", pass, expected: diff, got: diff });
    }

    // 11) 较大 n 的近似（新增）
    {
        const ps = new Array(15).fill(0.5);
        const exact = poissonBinomialProbGE(ps, 8);
        const approx = normalApproxProbGE(ps, 8);
        const pass = Math.abs(exact - approx) < 0.07;
        cases.push({ name: "Normal approx close (n=15, tol 0.07)", pass, expected: exact, got: approx });
    }

    return cases;
}

function TestPanel() {
    const [open, setOpen] = useState(false);
    const [cases, setCases] = useState<ReturnType<typeof runTests>>([]);
    useEffect(() => { setCases(runTests()); }, []);
    const passCount = cases.filter(c => c.pass).length;
    const failCount = cases.length - passCount;
    return (
        <div className="bg-white rounded-2xl shadow p-5">
            <div className="flex items-center justify-between">
                <h2 className="text-lg font-semibold">自检测试</h2>
                <button className="px-3 py-1.5 rounded-xl border" onClick={() => setOpen(v => !v)}>{open ? '收起' : '展开'}</button>
            </div>
            <p className="text-sm text-gray-500 mt-1">用于验证概率算法与极端情况。通过 {passCount}/{cases.length}，失败 {failCount}。</p>
            {open && (
                <div className="mt-3 divide-y">
                    {cases.map((c, i) => (
                        <div key={i} className="py-2 flex items-start gap-3">
                            <span className={`inline-flex h-5 w-5 items-center justify-center rounded-full text-xs ${c.pass ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>{c.pass ? '✓' : '✗'}</span>
                            <div className="text-sm">
                                <div className="font-medium">{c.name}</div>
                                <div className="text-gray-600">expected: {c.expected.toFixed(6)} | got: {c.got.toFixed(6)} {c.note ? `(${c.note})` : ''}</div>
                            </div>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

/* ===================== Supabase 表结构与 RLS 建议 =====================

-- 表：public.intents
create table if not exists public.intents (
  id uuid primary key default gen_random_uuid(),
  room text not null,
  name text not null,
  status text check (status in ('yes','maybe','no')) not null,
  earliest text not null,
  latest text not null,
  updated_at bigint not null
);
create index if not exists intents_room_idx on public.intents (room);

alter table public.intents enable row level security;
create policy "anon read by room" on public.intents for select using (true);
create policy "anon upsert" on public.intents for insert with check (true);
create policy "anon update" on public.intents for update using (true) with check (true);
create policy "anon delete" on public.intents for delete using (true);

// 更安全：把写操作改到 Edge Function，校验签名，仅开放只读给匿名。
*/
