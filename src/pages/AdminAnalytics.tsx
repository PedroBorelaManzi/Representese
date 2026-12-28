import React, { useState, useEffect, useRef, lazy, Suspense } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '../lib/supabase';
import { mensagemErroFuncao } from '../lib/edgeFunctionError';
import { segmentLabel } from '../lib/segments';
import { useSettings } from '../contexts/SettingsContext';
import { Navigate } from 'react-router-dom';
import { RefreshCw, BarChart3, Clock, LayoutDashboard, MousePointerClick, Search, ChevronDown, ChevronUp, User, Users, LineChart, Download, Building2, Phone, UserCog, Settings as SettingsIcon, X, Trash2, Mail, Loader2, ShieldAlert, Map as MapIcon, Filter, Instagram, FileText } from 'lucide-react';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
  PieChart, Pie, Cell
} from 'recharts';
import { motion, AnimatePresence } from 'framer-motion';
import { cn } from '../lib/utils';
import { exportRawLeadsAsExcel, exportSubscriptionLeadsAsExcel } from '../lib/rawLeadsExport';
import { toast } from 'sonner';
import { useConfirm } from '../components/ui';
import UserDossier from '../components/admin/UserDossier';
import { isHiddenAdminAccount } from '../lib/adminHiddenAccounts';
import { useIsMobile } from '../hooks/useIsMobile';
import { fetchAllRows, fetchAllRowsIn } from '../lib/fetchAllRows';

// Leaflet só carrega quando a aba Cobertura é aberta.
const CoverageMap = lazy(() => import('../components/admin/CoverageMap'));
const AdsFunnel = lazy(() => import('../components/admin/AdsFunnel'));
const InstagramStats = lazy(() => import('../components/admin/InstagramStats'));
const MonthlyReports = lazy(() => import('../components/admin/MonthlyReports'));

const USER_STATUS_LABEL: Record<string, string> = {
  active: 'Ativo', past_due: 'Inadimplente', canceled: 'Cancelado', trialing: 'Trial', inactive: 'Sem plano',
};
const USER_STATUS_STYLE: Record<string, string> = {
  active: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-400',
  past_due: 'bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-400',
  canceled: 'bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-400',
  trialing: 'bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-400',
  inactive: 'bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-400',
};
const USER_CYCLE_LABEL: Record<string, string> = { MONTHLY: 'Mensal', SEMIANNUAL: 'Semestral', ANNUAL: 'Anual' };
const fmtDiaCurto = (d?: string | null) => (d ? new Date(d).toLocaleDateString('pt-BR') : '—');

const ABAS: { id: 'sistema' | 'landing' | 'leads' | 'usuarios' | 'ficha' | 'cobertura' | 'funil' | 'instagram' | 'relatorios'; label: string; Icon: React.ElementType; ativa: string }[] = [
  { id: 'sistema', label: 'Sistema (Logados)', Icon: Users, ativa: 'bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-400 dark:ring-emerald-500/30' },
  { id: 'landing', label: 'Landing Page', Icon: LineChart, ativa: 'bg-indigo-50 text-indigo-700 ring-indigo-200 dark:bg-indigo-500/10 dark:text-indigo-400 dark:ring-indigo-500/30' },
  { id: 'leads', label: 'CRM & Leads', Icon: Building2, ativa: 'bg-amber-50 text-amber-700 ring-amber-200 dark:bg-amber-500/10 dark:text-amber-400 dark:ring-amber-500/30' },
  { id: 'usuarios', label: 'Gerenciar Usuários', Icon: UserCog, ativa: 'bg-blue-50 text-blue-700 ring-blue-200 dark:bg-blue-500/10 dark:text-blue-400 dark:ring-blue-500/30' },
  { id: 'ficha', label: 'Ficha Completa', Icon: User, ativa: 'bg-fuchsia-50 text-fuchsia-700 ring-fuchsia-200 dark:bg-fuchsia-500/10 dark:text-fuchsia-400 dark:ring-fuchsia-500/30' },
  { id: 'cobertura', label: 'Cobertura', Icon: MapIcon, ativa: 'bg-rose-50 text-rose-700 ring-rose-200 dark:bg-rose-500/10 dark:text-rose-400 dark:ring-rose-500/30' },
  { id: 'funil', label: 'Funil de anúncios', Icon: Filter, ativa: 'bg-teal-50 text-teal-700 ring-teal-200 dark:bg-teal-500/10 dark:text-teal-400 dark:ring-teal-500/30' },
  { id: 'instagram', label: 'Instagram', Icon: Instagram, ativa: 'bg-pink-50 text-pink-700 ring-pink-200 dark:bg-pink-500/10 dark:text-pink-400 dark:ring-pink-500/30' },
  { id: 'relatorios', label: 'Relatórios', Icon: FileText, ativa: 'bg-slate-100 text-slate-800 ring-slate-300 dark:bg-zinc-700/40 dark:text-zinc-100 dark:ring-zinc-500/40' },
];

const COLORS = [
  '#10b981', '#6366f1', '#f59e0b', '#ef4444', 
  '#3b82f6', '#8b5cf6', '#ec4899', '#14b8a6',
  '#f97316', '#0ea5e9'
];

// Helper para formatar o nome da rota e deixar mais bonito
const formatRouteName = (route: string) => {
  if (route === '/' || route === '') return 'Home/Landing';
  if (route.startsWith('/dashboard/')) {
    const section = route.replace('/dashboard/', '');
    return section ? section.charAt(0).toUpperCase() + section.slice(1) : 'Dashboard';
  }
  return route;
};

export default function AdminAnalytics() {
  const { settings, loading } = useSettings();

  // Só decide is_admin DEPOIS que as settings carregaram (do cache é instantâneo
  // pra quem já é admin; sem cache mostra o spinner até o fetch). Sem esta
  // espera a tela quicava pra /dashboard toda vez que abria.
  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-zinc-950">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-emerald-600" />
      </div>
    );
  }

  if (!settings.is_admin) {
    return <Navigate to="/dashboard" replace />;
  }

  return <AdminAnalyticsContent settings={settings} />;
}

interface UserMgmtRow {
  userId: string;
  email: string;
  createdAt: string;
  subscriptionStatus: string;
  planId: string | null;
  billingCycle: string | null;
  currentPeriodEnd: string | null;
  avgAccessesPerDay: number;
  lastAccess: string | null;
  lastLocation: string | null;
}

function AdminAnalyticsContent({ settings }: { settings: any }) {
  const [searchTerm, setSearchTerm] = useState('');
  const [expandedUser, setExpandedUser] = useState<string | null>(null);
  const [detailUser, setDetailUser] = useState<UserMgmtRow | null>(null);
  const [deletingUser, setDeletingUser] = useState(false);
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const tabsRef = useRef<HTMLDivElement>(null);
  const isMobile = useIsMobile();
  const [activeTab, setActiveTab] = useState<'sistema' | 'landing' | 'leads' | 'usuarios' | 'ficha' | 'cobertura' | 'funil' | 'instagram' | 'relatorios'>('sistema');

  // --- QUERY 1: Sistema (Usuários Logados) ---
  const { data, isLoading } = useQuery({
    queryKey: ['admin_analytics_v2'],
    queryFn: async () => {
      // 1. Busca os últimos 5000 eventos (limite razoável para client-side aggregation)
      const { data: eventsData, error: eventsError } = await fetchAllRows((from, to) =>
        supabase
          .from('user_events')
          .select('*')
          .order('created_at', { ascending: false })
          .order('id')
          .range(from, to),
        { maxRows: 5000 }
      );

      if (eventsError) throw eventsError;
      
      const events = eventsData || [];
      const pageViews = events.filter(e => e.event_type === 'page_view' && e.duration_seconds > 0);

      // 2. Extrai IDs únicos de usuários
      const userIds = Array.from(new Set(pageViews.map(e => e.user_id)));

      // 3. Busca e-mails e status de admin na tabela user_settings
      let emailMap = new Map<string, string>();
      let adminIds = new Set<string>();
      if (userIds.length > 0) {
        const { data: settingsData } = await fetchAllRowsIn(userIds, (bloco, from, to) =>
          supabase
            .from('user_settings')
            .select('user_id, email, is_admin')
            .in('user_id', bloco)
            .order('user_id')
            .range(from, to)
        );
          
        if (settingsData) {
          settingsData.forEach(s => {
            if (s.is_admin) {
              adminIds.add(s.user_id);
            } else {
              emailMap.set(s.user_id, s.email || 'Usuário Sem Email');
            }
          });
        }
      }

      // 4. Remove todos os pageViews que pertencem a administradores
      const filteredPageViews = pageViews.filter(e => !adminIds.has(e.user_id));

      // === Processamento Global ===
      const timeByRouteGlobal = filteredPageViews.reduce((acc, curr) => {
        const route = formatRouteName(curr.route || 'unknown');
        acc[route] = (acc[route] || 0) + (curr.duration_seconds || 0);
        return acc;
      }, {} as Record<string, number>);

      // Converte para array formato do recharts
      const globalChartData = Object.entries(timeByRouteGlobal)
        .map(([name, tempoSegundos]: [string, number]) => ({
          name,
          tempoSegundos,
          tempoMinutos: Number((tempoSegundos / 60).toFixed(2))
        }))
        .sort((a, b) => b.tempoSegundos - a.tempoSegundos)
        .slice(0, 10); // Top 10 rotas

      // === Processamento Por Usuário ===
      const userStatsMap = new Map<string, { totalTime: number, routes: Record<string, number> }>();
      
      filteredPageViews.forEach(curr => {
        const route = formatRouteName(curr.route || 'unknown');
        const uid = curr.user_id;
        
        if (!userStatsMap.has(uid)) {
          userStatsMap.set(uid, { totalTime: 0, routes: {} });
        }
        
        const uStat = userStatsMap.get(uid)!;
        uStat.totalTime += (curr.duration_seconds || 0);
        uStat.routes[route] = (uStat.routes[route] || 0) + (curr.duration_seconds || 0);
      });

      const usersList = Array.from(userStatsMap.entries()).map(([userId, stats]) => {
        // Converte as rotas em porcentagem pro PieChart
        const routesData = Object.entries(stats.routes)
          .map(([name, value]) => ({
            name,
            value,
            percentage: Number(((value / stats.totalTime) * 100).toFixed(1))
          }))
          .sort((a, b) => b.value - a.value);

        return {
          userId,
          email: emailMap.get(userId) || `ID: ${userId.substring(0, 8)}...`,
          totalTime: stats.totalTime,
          routesData
        };
      });

      usersList.sort((a, b) => b.totalTime - a.totalTime); // Mais ativos primeiro

      return {
        totalEvents: events.length,
        totalTimeGlobal: filteredPageViews.reduce((acc, curr) => acc + (curr.duration_seconds || 0), 0),
        globalChartData,
        usersList
      };
    },
    enabled: activeTab === 'sistema' && !!settings?.is_admin,
    // O QueryClient global usa staleTime: Infinity + cache persistido em IndexedDB
    // (offline-first pros representantes em campo) — sem isso, o admin veria
    // dados congelados no primeiro carregamento pra sempre, mesmo com F5.
    staleTime: 0,
    refetchOnMount: 'always',
  });

  // --- QUERY 2: Landing Page (Leads Anônimos) ---
  const { data: landingData, isLoading: isLoadingLanding } = useQuery({
    queryKey: ['admin_analytics_landing'],
    queryFn: async () => {
      const { data: eventsData, error } = await fetchAllRows((from, to) =>
        supabase
          .from('landing_events')
          .select('*')
          .order('created_at', { ascending: false })
          .order('id')
          .range(from, to),
        { maxRows: 10000 }
      );

      if (error) throw error;
      const events = eventsData || [];
      
      const timeBySection = events.reduce((acc, curr) => {
        const section = curr.section_id || 'unknown';
        acc[section] = (acc[section] || 0) + (curr.duration_seconds || 0);
        return acc;
      }, {} as Record<string, number>);

      const totalTime = events.reduce((acc, curr) => acc + (curr.duration_seconds || 0), 0);
      const uniqueSessions = new Set(events.map(e => e.session_id)).size;

      const chartData = Object.entries(timeBySection)
        .map(([name, tempoSegundos]: [string, number]) => ({
          name: name === 'hero' ? 'Início (Hero)' : name.charAt(0).toUpperCase() + name.slice(1),
          tempoSegundos,
          tempoMinutos: Number((tempoSegundos / 60).toFixed(2)),
          percentage: totalTime > 0 ? Number(((tempoSegundos / totalTime) * 100).toFixed(1)) : 0
        }))
        .sort((a, b) => b.tempoSegundos - a.tempoSegundos);

      return {
        totalEvents: events.length,
        totalTime,
        uniqueSessions,
        chartData
      };
    },
    enabled: activeTab === 'landing' && !!settings?.is_admin,
    staleTime: 0,
    refetchOnMount: 'always',
  });

  // --- QUERY 3: Leads & Assinantes (CRM) ---
  const { data: leadsData, isLoading: isLoadingLeads, refetch: refetchLeads, isFetching: isFetchingLeads } = useQuery({
    queryKey: ['admin_leads_crm'],
    queryFn: async () => {
      // user_settings.subscription_status é coluna legada (default 'active' desde
      // a criação da linha, nunca atualizada pelo webhook de pagamento) — não
      // reflete se o usuário realmente pagou. A fonte de verdade da assinatura é
      // user_entitlements, atualizada pelo webhook do Asaas em cada pagamento.
      const [{ data: leads, error: leadsError }, { data: entitlements, error: entError }] = await Promise.all([
        fetchAllRows((from, to) =>
          supabase.from('user_settings').select('user_id, email, phone, created_at, is_admin, billing_cep, billing_street, billing_number, billing_complement, billing_neighborhood, billing_city, billing_state, segments, segment_other').order('created_at', { ascending: false }).order('user_id').range(from, to)
        ),
        fetchAllRows((from, to) =>
          supabase.from('user_entitlements').select('user_id, subscription_status, plan_id').order('user_id').range(from, to)
        ),
      ]);
      if (leadsError) throw leadsError;
      if (entError) throw entError;

      const statusByUser = new Map((entitlements || []).map(e => [e.user_id, e.subscription_status]));
      return (leads || [])
        .filter(d => !d.is_admin)
        .map(d => ({ ...d, subscription_status: statusByUser.get(d.user_id) ?? 'inactive' }));
    },
    enabled: activeTab === 'leads' && !!settings?.is_admin,
    staleTime: 0,
    refetchOnMount: 'always',
  });

  // --- QUERY 4: Contatos capturados no formulário simples de /register (nome/e-mail/telefone) ---
  const { data: rawLeadsData, isLoading: isLoadingRawLeads, refetch: refetchRawLeads, isFetching: isFetchingRawLeads } = useQuery({
    queryKey: ['admin_raw_leads'],
    queryFn: async () => {
      const { data, error } = await fetchAllRows((from, to) =>
        supabase
          .from('leads')
          .select('id, name, email, phone, company, created_at')
          .order('created_at', { ascending: false })
          .order('id')
          .range(from, to)
      );
      if (error) throw error;
      return data;
    },
    enabled: activeTab === 'leads' && !!settings?.is_admin,
    staleTime: 0,
    refetchOnMount: 'always',
  });

  // --- QUERY 5: Gerenciar Usuários (status, uso e vencimento da assinatura) ---
  const { data: userMgmtData, isLoading: isLoadingUserMgmt, refetch: refetchUserMgmt, isFetching: isFetchingUserMgmt } = useQuery({
    queryKey: ['admin_user_management'],
    queryFn: async () => {
      const [{ data: profiles, error: profilesError }, { data: entitlements, error: entError }, { data: overview }] = await Promise.all([
        fetchAllRows((from, to) =>
          supabase.from('user_settings').select('user_id, email, created_at, is_admin').order('user_id').range(from, to)
        ),
        fetchAllRows((from, to) =>
          supabase.from('user_entitlements').select('user_id, subscription_status, plan_id, current_period_end, billing_cycle').order('user_id').range(from, to)
        ),
        // Nome, etapa do funil e origem vêm da mesma função da Ficha Completa. Se ela falhar a tabela
        // continua funcionando, só sem essas três colunas.
        supabase.rpc('admin_user_overview'),
      ]);
      if (profilesError) throw profilesError;
      if (entError) throw entError;
      const overviewByUser = new Map(
        ((overview || []) as { user_id: string; ultimo_acesso: string | null; nome: string | null; funil_etapa: string | null; origem_cadastro: string | null; plataforma: string | null }[])
          .map((o) => [o.user_id, o]),
      );

      // "Último acesso" e "acessos/dia" vêm de user_events (page_view), não de
      // auth.users.last_sign_in_at — esse campo não é alcançável pelo SDK do
      // cliente e fica desatualizado pra quem mantém sessão persistida (o app
      // não passa por login de novo a cada abertura). Janela de 30 dias.
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const { data: events, error: eventsError } = await fetchAllRows((from, to) =>
        supabase
          .from('user_events')
          .select('user_id, created_at')
          .eq('event_type', 'page_view')
          .gte('created_at', thirtyDaysAgo)
          .order('created_at', { ascending: false })
          .order('id')
          .range(from, to),
        { maxRows: 50000 }
      );
      if (eventsError) throw eventsError;

      const accessCountByUser = new Map<string, number>();
      const lastAccessByUser = new Map<string, string>();
      (events || []).forEach((e) => {
        accessCountByUser.set(e.user_id, (accessCountByUser.get(e.user_id) || 0) + 1);
        const prev = lastAccessByUser.get(e.user_id);
        if (!prev || e.created_at > prev) lastAccessByUser.set(e.user_id, e.created_at);
      });

      // Última localização de cada usuário, pra listar de cara na tabela sem
      // precisar abrir o detalhe um por um. Vem dos mesmos eventos session_open
      // usados no modal de detalhe (cidade/estado/país resolvidos pela Vercel).
      const { data: sessionEvents, error: sessionsError } = await fetchAllRows((from, to) =>
        supabase
          .from('user_events')
          .select('user_id, metadata, created_at')
          .eq('event_type', 'session_open')
          .gte('created_at', thirtyDaysAgo)
          .order('created_at', { ascending: false })
          .order('id')
          .range(from, to),
        { maxRows: 20000 }
      );
      if (sessionsError) throw sessionsError;

      const lastLocationByUser = new Map<string, string>();
      (sessionEvents || []).forEach((s) => {
        if (lastLocationByUser.has(s.user_id)) return; // já veio ordenado do mais recente
        const { city, region, country } = (s.metadata as Record<string, any>) || {};
        const label = [city, region, country].filter(Boolean).join(', ');
        if (label) lastLocationByUser.set(s.user_id, label);
      });

      const entByUser = new Map((entitlements || []).map((e) => [e.user_id, e]));

      return (profiles || [])
        .filter((p) => !p.is_admin && !isHiddenAdminAccount(p.email))
        .map((p) => {
          const ent = entByUser.get(p.user_id);
          const ov = overviewByUser.get(p.user_id);
          return {
            userId: p.user_id,
            nome: ov?.nome || null,
            etapa: ov?.funil_etapa || null,
            origem: ov?.origem_cadastro || null,
            plataforma: ov?.plataforma || null,
            email: p.email || 'Sem e-mail',
            createdAt: p.created_at,
            subscriptionStatus: ent?.subscription_status || 'inactive',
            planId: ent?.plan_id || null,
            billingCycle: ent?.billing_cycle || null,
            currentPeriodEnd: ent?.current_period_end || null,
            avgAccessesPerDay: (accessCountByUser.get(p.user_id) || 0) / 30,
            // Mesma regra da Ficha Completa: o mais recente entre o último evento
            // registrado (RPC) e o último page_view da janela.
            lastAccess: [ov?.ultimo_acesso, lastAccessByUser.get(p.user_id)].filter(Boolean).sort().pop() || null,
            lastLocation: lastLocationByUser.get(p.user_id) || null,
          };
        })
        .sort((a, b) => (b.lastAccess || '').localeCompare(a.lastAccess || ''));
    },
    enabled: activeTab === 'usuarios' && !!settings?.is_admin,
    staleTime: 0,
    refetchOnMount: 'always',
  });

  // --- Sessões recentes do usuário aberto no detalhe: última localização e
  // lista de dispositivos distintos (dispositivo mandado pelo cliente +
  // cidade/estado/país resolvidos pela Vercel no momento do login). ---
  const { data: userSessions } = useQuery({
    queryKey: ['admin_user_sessions', detailUser?.userId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('user_events')
        .select('metadata, created_at')
        .eq('user_id', detailUser!.userId)
        .eq('event_type', 'session_open')
        .order('created_at', { ascending: false })
        .limit(20);
      if (error) throw error;
      return (data || []) as { metadata: Record<string, any> | null; created_at: string }[];
    },
    enabled: !!detailUser,
    staleTime: 0,
  });

  const lastLocation = (() => {
    const withLocation = userSessions?.find((s) => s.metadata?.city || s.metadata?.region || s.metadata?.country);
    if (!withLocation) return null;
    const { city, region, country } = withLocation.metadata || {};
    return [city, region, country].filter(Boolean).join(', ') || null;
  })();

  const devices = (() => {
    if (!userSessions) return [];
    const byLabel = new Map<string, string>(); // label -> created_at mais recente
    userSessions.forEach((s) => {
      const label = s.metadata?.label || 'Dispositivo desconhecido';
      if (!byLabel.has(label)) byLabel.set(label, s.created_at);
    });
    return Array.from(byLabel.entries()).map(([label, lastSeen]) => ({ label, lastSeen }));
  })();

  /** Exclusão definitiva de outra conta pelo painel — cancela a assinatura no
   *  Asaas (se houver) e apaga tudo, via a mesma Edge Function usada pra
   *  exclusão de conta própria (delete-account), só que passando o id de
   *  quem deve ser excluído. Só funciona pra quem está logado como admin —
   *  a função confere isso de novo no servidor antes de apagar qualquer coisa. */
  const handleDeleteUser = async (target: UserMgmtRow) => {
    const ok = await confirm({
      title: 'Excluir usuário definitivamente',
      message: `Isso cancela a assinatura de ${target.email} (se houver) e apaga a conta e todos os dados dela pra sempre. Não tem como desfazer.`,
      confirmLabel: 'Excluir definitivamente',
      tone: 'danger',
    });
    if (!ok) return;

    setDeletingUser(true);
    try {
      const { data, error } = await supabase.functions.invoke('delete-account', {
        body: { targetUserId: target.userId },
      });
      if (error) throw new Error(await mensagemErroFuncao(error));
      if (!data?.success) throw new Error(data?.message || 'exclusão não confirmada');

      toast.success(`Conta de ${target.email} excluída.`);
      if (data.aviso) toast.warning(data.aviso, { duration: 20000 });
      setDetailUser(null);
      queryClient.invalidateQueries({ queryKey: ['admin_user_management'] });
    } catch (err: any) {
      toast.error(`Erro ao excluir: ${err.message || 'tente novamente'}`);
    } finally {
      setDeletingUser(false);
    }
  };

  const exportRawLeadsToCSV = async () => {
    if (!rawLeadsData || rawLeadsData.length === 0) return;
    try {
      await exportRawLeadsAsExcel(rawLeadsData);
    } catch {
      toast.error('Erro ao gerar o Excel dos contatos.');
    }
  };

  const exportToCSV = async () => {
    if (!leadsData || leadsData.length === 0) return;
    try {
      await exportSubscriptionLeadsAsExcel(leadsData);
    } catch {
      toast.error('Erro ao gerar o Excel da base de leads.');
    }
  };

  // No celular a barra de abas rola de lado: a aba escolhida precisa ficar à vista.
  useEffect(() => {
    tabsRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  }, [activeTab]);

  const formatTime = (seconds: number) => {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m ${s}s`;
  };

  const filteredUsers = data?.usersList.filter(u => 
    u.email.toLowerCase().includes(searchTerm.toLowerCase())
  ) || [];

  // Check removido daqui pois o wrapper principal já o faz

  return (
    <div className="w-full max-w-7xl mx-auto p-3 sm:p-4 md:p-8 space-y-4 md:space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-500">
      
      <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl sm:text-3xl font-bold tracking-tight text-zinc-900 dark:text-white flex items-center gap-2.5 sm:gap-3">
            <span className="flex items-center justify-center w-9 h-9 sm:w-12 sm:h-12 rounded-xl sm:rounded-2xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/30 shrink-0">
              <LayoutDashboard className="w-5 h-5 sm:w-6 sm:h-6 text-emerald-600" />
            </span>
            Analytics Global
          </h1>
          <p className="text-zinc-500 mt-1.5 sm:mt-2 text-xs sm:text-base">Métricas de comportamento de usuários e visitantes da página de vendas.</p>
        </div>
      </div>

      {/* Abas */}
      <div className="sticky top-0 z-20 -mx-3 sm:mx-0 px-3 sm:px-0 py-1.5 bg-slate-50/90 dark:bg-zinc-950/90 backdrop-blur sm:static sm:bg-transparent sm:backdrop-blur-none sm:py-0">
      <div ref={tabsRef} className="rounded-2xl border border-slate-200 dark:border-zinc-700/70 bg-white dark:bg-zinc-900 p-1 sm:p-1.5 shadow-sm overflow-x-auto snap-x [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div className="flex items-center gap-1 min-w-max" role="tablist">
          {ABAS.map(({ id, label, Icon, ativa }) => (
            <button
              key={id}
              role="tab"
              aria-selected={activeTab === id}
              onClick={() => setActiveTab(id)}
              className={cn(
                "flex items-center gap-1.5 sm:gap-2 px-3 sm:px-4 py-2 sm:py-2.5 rounded-xl text-xs sm:text-sm font-semibold transition-all whitespace-nowrap snap-center",
                activeTab === id
                  ? `${ativa} shadow-sm ring-1 ring-inset`
                  : "text-slate-500 hover:text-slate-800 hover:bg-slate-50 dark:hover:text-zinc-200 dark:hover:bg-zinc-800/60"
              )}
            >
              <Icon className="w-4 h-4" />
              {label}
            </button>
          ))}
        </div>
      </div>
      </div>

      {activeTab === 'ficha' && <UserDossier />}
      {activeTab === 'instagram' && (
        <Suspense fallback={<div className="py-20 text-center text-slate-400">Carregando Instagram…</div>}>
          <InstagramStats />
        </Suspense>
      )}
      {activeTab === 'relatorios' && (
        <Suspense fallback={<div className="py-20 text-center text-slate-400">Carregando relatórios…</div>}>
          <MonthlyReports />
        </Suspense>
      )}
      {activeTab === 'funil' && (
        <Suspense fallback={<div className="py-20 text-center text-slate-400">Carregando funil…</div>}>
          <AdsFunnel />
        </Suspense>
      )}
      {activeTab === 'cobertura' && (
        <Suspense fallback={<div className="py-20 text-center text-slate-400">Carregando mapa…</div>}>
          <CoverageMap />
        </Suspense>
      )}

      {activeTab === 'sistema' && (
        isLoading ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map(i => (
             <div key={i} className="h-32 bg-zinc-100 dark:bg-zinc-800 rounded-2xl animate-pulse"></div>
          ))}
        </div>
      ) : (
        <>
          {/* Top Cards */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="bg-white dark:bg-zinc-900 p-4 sm:p-6 rounded-2xl shadow-sm border border-slate-200 dark:border-zinc-700/70 flex flex-col justify-center">
              <div className="flex items-center gap-3 mb-2">
                <span className="flex items-center justify-center w-9 h-9 rounded-xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-100 dark:border-emerald-500/20">
                  <MousePointerClick className="w-5 h-5 text-emerald-600" />
                </span>
                <h3 className="text-xs sm:text-sm font-semibold text-zinc-500">Total de Eventos Capturados</h3>
              </div>
              <p className="text-3xl sm:text-4xl font-black text-zinc-900 dark:text-white tracking-tight">
                {data?.totalEvents.toLocaleString()}
              </p>
            </div>
            
            <div className="bg-white dark:bg-zinc-900 p-4 sm:p-6 rounded-2xl shadow-sm border border-slate-200 dark:border-zinc-700/70 flex flex-col justify-center">
              <div className="flex items-center gap-3 mb-2">
                <span className="flex items-center justify-center w-9 h-9 rounded-xl bg-indigo-50 dark:bg-indigo-500/10 border border-indigo-100 dark:border-indigo-500/20">
                  <Clock className="w-5 h-5 text-indigo-600" />
                </span>
                <h3 className="text-xs sm:text-sm font-semibold text-zinc-500">Tempo de Tela Acumulado (Todos)</h3>
              </div>
              <p className="text-3xl sm:text-4xl font-black text-zinc-900 dark:text-white tracking-tight">
                {formatTime(data?.totalTimeGlobal || 0)}
              </p>
            </div>
          </div>

          {/* Gráfico Geral de Rotas */}
          <div className="bg-white dark:bg-zinc-900 p-4 sm:p-6 rounded-2xl shadow-sm border border-slate-200 dark:border-zinc-700/70">
             <div className="flex items-center gap-3 mb-6">
                <BarChart3 className="w-6 h-6 text-zinc-900 dark:text-white" />
                <h3 className="text-lg sm:text-xl font-semibold text-zinc-900 dark:text-white">Tempo Geral por Seção (Top 10)</h3>
              </div>
              
              <div className="h-[280px] sm:h-[350px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={data?.globalChartData} margin={isMobile ? { top: 12, right: 6, left: -18, bottom: 10 } : { top: 20, right: 30, left: 20, bottom: 25 }}>
                    <CartesianGrid strokeDasharray="3 3" opacity={0.1} vertical={false} />
                    <XAxis 
                      dataKey="name" 
                      tick={{ fill: '#888888', fontSize: isMobile ? 10 : 12 }} 
                      tickLine={false}
                      axisLine={false}
                      dy={10}
                      interval={isMobile ? 'preserveStartEnd' : 0}
                      angle={isMobile ? -35 : 0}
                      textAnchor={isMobile ? 'end' : 'middle'}
                      height={isMobile ? 60 : 30}
                    />
                    <YAxis 
                      tick={{ fill: '#888888', fontSize: 12 }} 
                      tickLine={false}
                      axisLine={false}
                      tickFormatter={(value) => `${value}m`}
                    />
                    <Tooltip 
                      cursor={{ fill: 'rgba(16, 185, 129, 0.05)' }}
                      contentStyle={{ borderRadius: '12px', border: 'none', boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)' }}
                      formatter={(value: number) => [`${value} minutos`, 'Tempo Gasto']}
                    />
                    <Bar dataKey="tempoMinutos" fill="#10b981" radius={[6, 6, 0, 0]}>
                      {data?.globalChartData.map((entry, index) => (
                        <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
          </div>

          {/* Análise por Usuário */}
          <div className="bg-white dark:bg-zinc-900 rounded-2xl shadow-sm border border-slate-200 dark:border-zinc-700/70 overflow-hidden flex flex-col min-h-[500px]">
            <div className="p-4 sm:p-6 border-b border-slate-100 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <h3 className="text-lg sm:text-xl font-semibold text-zinc-900 dark:text-white flex items-center gap-3">
                <User className="w-5 h-5 text-indigo-500" />
                Tempo de Tela por Usuário
              </h3>
              
              <div className="relative max-w-sm w-full">
                <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                <input 
                  type="text" 
                  placeholder="Buscar usuário por email..." 
                  value={searchTerm}
                  onChange={e => setSearchTerm(e.target.value)}
                  className="w-full pl-9 pr-4 py-2 bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 rounded-xl text-sm outline-none focus:border-emerald-500 transition-colors dark:text-white"
                />
              </div>
            </div>

            <div className="flex-1 overflow-y-auto custom-scrollbar p-2">
              {filteredUsers.length === 0 ? (
                <div className="p-10 text-center text-slate-400">Nenhum usuário encontrado.</div>
              ) : (
                <div className="space-y-2">
                  {filteredUsers.map((userStats) => {
                    const isExpanded = expandedUser === userStats.userId;
                    
                    return (
                      <div key={userStats.userId} className="border border-slate-200 dark:border-zinc-700/60 rounded-xl overflow-hidden transition-all duration-300">
                        <button 
                          onClick={() => setExpandedUser(isExpanded ? null : userStats.userId)}
                          className={cn(
                            "w-full flex items-center justify-between p-4 transition-colors",
                            isExpanded ? "bg-slate-50 dark:bg-zinc-800/40" : "hover:bg-slate-50 dark:hover:bg-zinc-800/20 bg-white dark:bg-zinc-900"
                          )}
                        >
                          <div className="flex items-center gap-3">
                            <div className="w-10 h-10 rounded-full bg-emerald-100 dark:bg-emerald-900/30 flex items-center justify-center text-emerald-600 dark:text-emerald-400 font-bold uppercase">
                              {userStats.email.charAt(0)}
                            </div>
                            <div className="text-left">
                              <p className="font-semibold text-slate-800 dark:text-zinc-100 text-sm">{userStats.email}</p>
                              <p className="text-xs text-slate-500 font-medium">{formatTime(userStats.totalTime)} de uso ativo</p>
                            </div>
                          </div>
                          <div className="flex items-center gap-4 text-slate-400">
                            {isExpanded ? <ChevronUp className="w-5 h-5" /> : <ChevronDown className="w-5 h-5" />}
                          </div>
                        </button>
                        
                        {/* Corpo Expandido (Gráfico de Pizza % + Detalhes) */}
                        {isExpanded && (
                          <div className="p-6 bg-slate-50/50 dark:bg-zinc-900/50 border-t border-slate-100 dark:border-zinc-800/50 animate-in fade-in slide-in-from-top-2 duration-300">
                            <div className="flex flex-col lg:flex-row items-center gap-8">
                              {/* Pie Chart */}
                              <div className="w-full lg:w-1/2 h-[300px]">
                                <h4 className="text-sm font-bold text-slate-700 dark:text-zinc-300 mb-4 text-center">Distribuição de Tempo (%)</h4>
                                <ResponsiveContainer width="100%" height="100%">
                                  <PieChart>
                                    <Pie
                                      data={userStats.routesData}
                                      cx="50%"
                                      cy="50%"
                                      innerRadius={60}
                                      outerRadius={100}
                                      paddingAngle={2}
                                      dataKey="percentage"
                                      nameKey="name"
                                      label={({ name, percentage }) => `${name} (${percentage}%)`}
                                      labelLine={false}
                                    >
                                      {userStats.routesData.map((entry, index) => (
                                        <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
                                      ))}
                                    </Pie>
                                    <Tooltip 
                                      formatter={(value: number, name: string) => [`${value}% do tempo`, name]}
                                      contentStyle={{ borderRadius: '12px', border: 'none', boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)' }}
                                    />
                                  </PieChart>
                                </ResponsiveContainer>
                              </div>
                              
                              {/* Lista de Rotas */}
                              <div className="w-full lg:w-1/2">
                                <h4 className="text-sm font-bold text-slate-700 dark:text-zinc-300 mb-4">Detalhamento por Seção</h4>
                                <div className="space-y-3">
                                  {userStats.routesData.map((route, i) => (
                                    <div key={route.name} className="flex items-center justify-between text-sm">
                                      <div className="flex items-center gap-2">
                                        <div className="w-3 h-3 rounded-full" style={{ backgroundColor: COLORS[i % COLORS.length] }}></div>
                                        <span className="font-medium text-slate-600 dark:text-zinc-400">{route.name}</span>
                                      </div>
                                      <div className="flex items-center gap-4">
                                        <span className="text-slate-500 text-xs w-16 text-right">{formatTime(route.value)}</span>
                                        <span className="font-bold text-slate-800 dark:text-zinc-200 w-12 text-right">{route.percentage}%</span>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </>
        )
      )}

      {activeTab === 'landing' && (
        isLoadingLanding ? (
           <div className="h-32 bg-zinc-100 dark:bg-zinc-800 rounded-2xl animate-pulse"></div>
        ) : (
          <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-300">
            {/* Top Cards Landing */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="bg-white dark:bg-zinc-900 p-4 sm:p-6 rounded-2xl shadow-sm border border-slate-200 dark:border-zinc-700/70 flex flex-col justify-center">
                <div className="flex items-center gap-3 mb-2">
                  <span className="flex items-center justify-center w-9 h-9 rounded-xl bg-indigo-50 dark:bg-indigo-500/10 border border-indigo-100 dark:border-indigo-500/20">
                    <Users className="w-5 h-5 text-indigo-600" />
                  </span>
                  <h3 className="text-xs sm:text-sm font-semibold text-zinc-500">Visitantes Únicos (Sessões)</h3>
                </div>
                <p className="text-3xl sm:text-4xl font-black text-zinc-900 dark:text-white tracking-tight">
                  {landingData?.uniqueSessions.toLocaleString()}
                </p>
              </div>
              <div className="bg-white dark:bg-zinc-900 p-4 sm:p-6 rounded-2xl shadow-sm border border-slate-200 dark:border-zinc-700/70 flex flex-col justify-center">
                <div className="flex items-center gap-3 mb-2">
                  <span className="flex items-center justify-center w-9 h-9 rounded-xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-100 dark:border-emerald-500/20">
                    <MousePointerClick className="w-5 h-5 text-emerald-600" />
                  </span>
                  <h3 className="text-xs sm:text-sm font-semibold text-zinc-500">Total de Interações</h3>
                </div>
                <p className="text-3xl sm:text-4xl font-black text-zinc-900 dark:text-white tracking-tight">
                  {landingData?.totalEvents.toLocaleString()}
                </p>
              </div>
              <div className="bg-white dark:bg-zinc-900 p-4 sm:p-6 rounded-2xl shadow-sm border border-slate-200 dark:border-zinc-700/70 flex flex-col justify-center">
                <div className="flex items-center gap-3 mb-2">
                  <span className="flex items-center justify-center w-9 h-9 rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-100 dark:border-amber-500/20">
                    <Clock className="w-5 h-5 text-amber-500" />
                  </span>
                  <h3 className="text-xs sm:text-sm font-semibold text-zinc-500">Tempo de Leitura Global</h3>
                </div>
                <p className="text-3xl sm:text-4xl font-black text-zinc-900 dark:text-white tracking-tight">
                  {formatTime(landingData?.totalTime || 0)}
                </p>
              </div>
            </div>

            {/* Gráfico Geral de Funil da Landing Page */}
            <div className="bg-white dark:bg-zinc-900 p-4 sm:p-6 rounded-2xl shadow-sm border border-slate-200 dark:border-zinc-700/70 flex flex-col lg:flex-row items-center gap-8">
              <div className="w-full lg:w-1/2 h-[400px]">
                 <div className="flex items-center gap-3 mb-6">
                  <LineChart className="w-6 h-6 text-zinc-900 dark:text-white" />
                  <h3 className="text-lg sm:text-xl font-semibold text-zinc-900 dark:text-white">Atenção por Seção (Minutos)</h3>
                </div>
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={landingData?.chartData} layout="vertical" margin={{ top: 10, right: 30, left: 40, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" opacity={0.1} horizontal={false} />
                    <XAxis type="number" tick={{ fill: '#888888', fontSize: 12 }} axisLine={false} tickLine={false} />
                    <YAxis dataKey="name" type="category" tick={{ fill: '#888888', fontSize: 12 }} axisLine={false} tickLine={false} />
                    <Tooltip 
                      cursor={{ fill: 'rgba(99, 102, 241, 0.05)' }}
                      contentStyle={{ borderRadius: '12px', border: 'none', boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)' }}
                      formatter={(value: number) => [`${value} minutos`, 'Tempo Gasto']}
                    />
                    <Bar dataKey="tempoMinutos" fill="#6366f1" radius={[0, 6, 6, 0]}>
                      {landingData?.chartData.map((entry, index) => (
                        <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>

              {/* Lista Detalhada em Pizza */}
              <div className="w-full lg:w-1/2">
                <h4 className="text-sm font-bold text-slate-700 dark:text-zinc-300 mb-6">Onde eles mais leem? (% do Tempo)</h4>
                <div className="flex flex-col sm:flex-row items-center gap-6">
                  <div className="w-48 h-48">
                    <ResponsiveContainer width="100%" height="100%">
                      <PieChart>
                        <Pie
                          data={landingData?.chartData}
                          cx="50%"
                          cy="50%"
                          innerRadius={50}
                          outerRadius={80}
                          paddingAngle={2}
                          dataKey="percentage"
                          nameKey="name"
                          labelLine={false}
                        >
                          {landingData?.chartData.map((entry, index) => (
                            <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
                          ))}
                        </Pie>
                        <Tooltip 
                          formatter={(value: number) => [`${value}% do tempo`, 'Visibilidade']}
                          contentStyle={{ borderRadius: '12px', border: 'none', boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)' }}
                        />
                      </PieChart>
                    </ResponsiveContainer>
                  </div>
                  
                  <div className="flex-1 space-y-3 w-full">
                    {landingData?.chartData.map((route, i) => (
                      <div key={route.name} className="flex items-center justify-between text-sm p-2 rounded-lg hover:bg-slate-50 dark:hover:bg-zinc-800 transition-colors">
                        <div className="flex items-center gap-2">
                          <div className="w-3 h-3 rounded-full" style={{ backgroundColor: COLORS[i % COLORS.length] }}></div>
                          <span className="font-medium text-slate-600 dark:text-zinc-400">{route.name}</span>
                        </div>
                        <div className="flex items-center gap-4">
                          <span className="text-slate-500 text-xs text-right hidden sm:block">{formatTime(route.tempoSegundos)}</span>
                          <span className="font-bold text-slate-800 dark:text-zinc-200 w-10 text-right">{route.percentage}%</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </div>
        )
      )}

      {activeTab === 'leads' && (
        <div className="space-y-6">
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => { refetchRawLeads(); refetchLeads(); }}
            disabled={isFetchingRawLeads || isFetchingLeads}
            data-testid="leads-recarregar"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-zinc-800 text-[11px] font-black uppercase tracking-widest text-slate-500 hover:text-slate-800 dark:hover:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-800/50 disabled:opacity-50 shrink-0"
          >
            <RefreshCw className={cn('w-3.5 h-3.5', (isFetchingRawLeads || isFetchingLeads) && 'animate-spin')} /> Recarregar
          </button>
        </div>
        {isLoadingRawLeads ? (
          <div className="h-48 bg-zinc-100 dark:bg-zinc-800 rounded-2xl animate-pulse"></div>
        ) : (
          <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-3xl overflow-hidden shadow-sm">
            <div className="p-4 sm:p-6 border-b border-slate-200 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <h3 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white">Contatos capturados (antes dos planos)</h3>
                <p className="text-sm text-slate-500 dark:text-zinc-400">
                  Todo mundo que deixou contato: quem preencheu nome/e-mail/telefone no formulário de /register no site e,
                  automaticamente, quem criou conta pelo aplicativo (Android ou iOS). Reenviar o mesmo e-mail só atualiza
                  a linha, nunca duplica. Ainda não é necessariamente cliente — quem avançou além do cadastro aparece em
                  "Gerenciar Usuários", com a etapa do funil.
                </p>
              </div>
              <button
                onClick={exportRawLeadsToCSV}
                disabled={!rawLeadsData || rawLeadsData.length === 0}
                className="flex items-center gap-2 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 px-4 py-2 rounded-xl font-bold text-sm hover:bg-emerald-100 dark:hover:bg-emerald-500/20 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Download className="w-4 h-4" />
                Exportar Excel
              </button>
            </div>
            <ul className="md:hidden divide-y divide-slate-100 dark:divide-zinc-800">
              {rawLeadsData?.map(lead => (
                <li key={lead.id} className="px-4 py-3 space-y-0.5">
                  <div className="flex items-start justify-between gap-3">
                    <p className="font-bold text-slate-900 dark:text-white text-sm break-words min-w-0">{lead.name}</p>
                    <span className="text-[11px] text-slate-400 shrink-0">{fmtDiaCurto(lead.created_at)}</span>
                  </div>
                  <p className="text-xs text-slate-600 dark:text-zinc-300 break-all">{lead.email}</p>
                  <p className="text-xs text-slate-500 dark:text-zinc-400">
                    {lead.phone || 'sem WhatsApp'}{lead.company ? ` · ${lead.company}` : ''}
                  </p>
                </li>
              ))}
              {rawLeadsData?.length === 0 && (
                <li className="px-4 py-10 text-center text-sm text-slate-500 dark:text-zinc-400">Nenhum contato capturado ainda.</li>
              )}
            </ul>
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left text-sm whitespace-nowrap">
                <thead className="bg-slate-50 dark:bg-zinc-800/50 text-slate-500 dark:text-zinc-400 font-medium">
                  <tr>
                    <th className="px-6 py-4">Data</th>
                    <th className="px-6 py-4">Nome</th>
                    <th className="px-6 py-4">E-mail</th>
                    <th className="px-6 py-4">WhatsApp</th>
                    <th className="px-6 py-4">Empresa</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-zinc-800">
                  {rawLeadsData?.map(lead => (
                    <tr key={lead.id} className="hover:bg-slate-50 dark:hover:bg-zinc-800/30 transition-colors">
                      <td className="px-6 py-4 text-slate-600 dark:text-zinc-300">
                        {new Date(lead.created_at).toLocaleDateString('pt-BR')}
                      </td>
                      <td className="px-6 py-4 text-slate-900 dark:text-white font-medium">
                        {lead.name}
                      </td>
                      <td className="px-6 py-4 text-slate-600 dark:text-zinc-300">
                        {lead.email}
                      </td>
                      <td className="px-6 py-4 text-slate-600 dark:text-zinc-300">
                        {lead.phone}
                      </td>
                      <td className="px-6 py-4 text-slate-600 dark:text-zinc-300">
                        {lead.company || '-'}
                      </td>
                    </tr>
                  ))}
                  {rawLeadsData?.length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-6 py-12 text-center text-slate-500 dark:text-zinc-400">
                        Nenhum contato capturado ainda.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
        {isLoadingLeads ? (
          <div className="h-64 bg-zinc-100 dark:bg-zinc-800 rounded-2xl animate-pulse"></div>
        ) : (
          <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-3xl overflow-hidden shadow-sm">
            <div className="p-4 sm:p-6 border-b border-slate-200 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <h3 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white">Contas criadas no sistema (login de verdade)</h3>
                <p className="text-sm text-slate-500 dark:text-zinc-400">
                  Diferente da tabela de "Contatos" acima: aqui só entra quem realmente criou conta (tem login no site). A
                  mesma pessoa pode aparecer nas duas tabelas — uma vez como contato que preencheu o formulário, outra
                  como conta de verdade — isso não é duplicidade, são dois estágios diferentes.
                </p>
              </div>
              <button
                onClick={exportToCSV}
                disabled={!leadsData || leadsData.length === 0}
                className="flex items-center gap-2 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 px-4 py-2 rounded-xl font-bold text-sm hover:bg-emerald-100 dark:hover:bg-emerald-500/20 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Download className="w-4 h-4" />
                Exportar Excel
              </button>
            </div>
            
            <ul className="md:hidden divide-y divide-slate-100 dark:divide-zinc-800">
              {leadsData?.map(lead => {
                const areas = [...(lead.segments || []).map(segmentLabel), lead.segment_other && `Outro: ${lead.segment_other}`].filter(Boolean).join(', ');
                const cidadeUf = [lead.billing_city, lead.billing_state].filter(Boolean).join('/');
                const rotulo = lead.subscription_status === 'active' ? 'Assinante' : lead.subscription_status === 'inactive' ? 'Sem plano' : 'Inativo/Canc';
                return (
                  <li key={lead.user_id} className="px-4 py-3 space-y-1">
                    <div className="flex items-start justify-between gap-3">
                      <p className="font-bold text-slate-900 dark:text-white text-sm break-all min-w-0">{lead.email}</p>
                      <span className={cn(
                        'px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider shrink-0',
                        lead.subscription_status === 'active'
                          ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-400'
                          : lead.subscription_status === 'inactive'
                          ? 'bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-400'
                          : 'bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-400'
                      )}>{rotulo}</span>
                    </div>
                    <p className="text-xs text-slate-500 dark:text-zinc-400">
                      {fmtDiaCurto(lead.created_at)} · {lead.phone || 'sem WhatsApp'}{cidadeUf ? ` · ${cidadeUf}` : ''}
                    </p>
                    {areas && <p className="text-xs text-slate-500 dark:text-zinc-400 break-words">{areas}</p>}
                  </li>
                );
              })}
              {leadsData?.length === 0 && (
                <li className="px-4 py-10 text-center text-sm text-slate-500 dark:text-zinc-400">Nenhum lead encontrado.</li>
              )}
            </ul>
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left text-sm whitespace-nowrap">
                <thead className="bg-slate-50 dark:bg-zinc-800/50 text-slate-500 dark:text-zinc-400 font-medium">
                  <tr>
                    <th className="px-6 py-4">Data</th>
                    <th className="px-6 py-4">E-mail</th>
                    <th className="px-6 py-4">WhatsApp</th>
                    <th className="px-6 py-4">Endereço</th>
                    <th className="px-6 py-4">Mercado de atuação</th>
                    <th className="px-6 py-4">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-zinc-800">
                  {leadsData?.map(lead => {
                    const areas = [...(lead.segments || []).map(segmentLabel), lead.segment_other && `Outro: ${lead.segment_other}`].filter(Boolean).join(', ');
                    const enderecoCompleto = [
                      lead.billing_street && `${lead.billing_street}, ${lead.billing_number || 'S/N'}`,
                      lead.billing_complement,
                      lead.billing_neighborhood,
                      lead.billing_cep && `CEP ${lead.billing_cep}`,
                    ].filter(Boolean).join(' — ');
                    const cidadeUf = [lead.billing_city, lead.billing_state].filter(Boolean).join('/');
                    return (
                    <tr key={lead.user_id} className="hover:bg-slate-50 dark:hover:bg-zinc-800/30 transition-colors">
                      <td className="px-6 py-4 text-slate-600 dark:text-zinc-300">
                        {new Date(lead.created_at).toLocaleDateString('pt-BR')}
                      </td>
                      <td className="px-6 py-4 text-slate-900 dark:text-white font-medium">
                        {lead.email}
                      </td>
                      <td className="px-6 py-4 text-slate-600 dark:text-zinc-300">
                        {lead.phone || '-'}
                      </td>
                      <td className="px-6 py-4 text-slate-600 dark:text-zinc-300" title={enderecoCompleto || undefined}>
                        {cidadeUf || '-'}
                      </td>
                      <td className="px-6 py-4 text-slate-600 dark:text-zinc-300 max-w-[260px] truncate" title={areas || undefined}>
                        {areas || '-'}
                      </td>
                      <td className="px-6 py-4">
                        <span className={cn(
                          "px-2.5 py-1 rounded-full text-[11px] font-bold uppercase tracking-wider",
                          lead.subscription_status === 'active'
                            ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-400"
                            : lead.subscription_status === 'inactive'
                            ? "bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-400"
                            : "bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-400"
                        )}>
                          {lead.subscription_status === 'active' ? 'Assinante' : lead.subscription_status === 'inactive' ? 'Sem plano' : 'Inativo/Canc'}
                        </span>
                      </td>
                    </tr>
                    );
                  })}
                  {leadsData?.length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-6 py-12 text-center text-slate-500 dark:text-zinc-400">
                        Nenhum lead encontrado.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
        </div>
      )}

      {activeTab === 'usuarios' && (
        isLoadingUserMgmt ? (
          <div className="h-64 bg-zinc-100 dark:bg-zinc-800 rounded-2xl animate-pulse"></div>
        ) : (
          <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-3xl overflow-hidden shadow-sm">
            <div className="p-4 sm:p-6 border-b border-slate-200 dark:border-zinc-800">
              <div className="flex items-start justify-between gap-3">
                <h3 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white">Gerenciar Usuários</h3>
                <button
                  type="button"
                  onClick={() => refetchUserMgmt()}
                  disabled={isFetchingUserMgmt}
                  data-testid="usuarios-recarregar"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-zinc-800 text-[11px] font-black uppercase tracking-widest text-slate-500 hover:text-slate-800 dark:hover:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-800/50 disabled:opacity-50 shrink-0"
                >
                  <RefreshCw className={cn('w-3.5 h-3.5', isFetchingUserMgmt && 'animate-spin')} /> Recarregar
                </button>
              </div>
              <p className="text-sm text-slate-500 dark:text-zinc-400">
                Todo mundo que concluiu o cadastro, pelo site, Android ou iOS: quem ficou escolhendo o plano, quem começou
                o pagamento e quem já assina. "Etapa" mostra onde cada pessoa parou; "Acessos/dia" é a média de aberturas
                do sistema por dia nos últimos 30 dias.
              </p>
            </div>
            <ul className="md:hidden divide-y divide-slate-100 dark:divide-zinc-800">
              {userMgmtData?.map((u) => {
                const dias = u.currentPeriodEnd ? Math.ceil((new Date(u.currentPeriodEnd).getTime() - Date.now()) / 86400000) : null;
                const vencePerto = u.subscriptionStatus === 'active' && dias !== null && dias <= 15;
                return (
                  <li key={u.userId} className="px-4 py-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="font-bold text-slate-900 dark:text-white text-sm break-words">{u.nome || u.email}</p>
                        {u.nome && <p className="text-xs text-slate-500 dark:text-zinc-400 break-all">{u.email}</p>}
                      </div>
                      <button
                        onClick={() => setDetailUser(u)}
                        aria-label="Ver dados e gerenciar esta conta"
                        className="p-2 -mr-2 -mt-1 rounded-xl text-slate-400 hover:text-blue-600 active:bg-blue-50 dark:active:bg-blue-500/10 shrink-0"
                      >
                        <SettingsIcon className="w-5 h-5" />
                      </button>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <span className={cn('px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider', USER_STATUS_STYLE[u.subscriptionStatus] || USER_STATUS_STYLE.inactive)}>
                        {USER_STATUS_LABEL[u.subscriptionStatus] || u.subscriptionStatus}
                      </span>
                      {u.etapa && <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-sky-50 text-sky-700 dark:bg-sky-500/10 dark:text-sky-400">{u.etapa}</span>}
                      {u.origem && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-400">
                          {u.origem === 'app' ? 'App' : 'Site'}{u.plataforma ? ` · ${u.plataforma}` : ''}
                        </span>
                      )}
                    </div>
                    <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                      <div><dt className="text-slate-400">Plano</dt><dd className="text-slate-700 dark:text-zinc-300 capitalize">{u.planId && u.planId !== 'none' ? u.planId : '—'}{u.billingCycle ? ` · ${USER_CYCLE_LABEL[u.billingCycle] || u.billingCycle}` : ''}</dd></div>
                      <div><dt className="text-slate-400">Acessos/dia</dt><dd className="text-slate-700 dark:text-zinc-300">{u.avgAccessesPerDay > 0 ? `${u.avgAccessesPerDay.toFixed(1)}/dia` : '—'}</dd></div>
                      <div><dt className="text-slate-400">Último acesso</dt><dd className="text-slate-700 dark:text-zinc-300">{u.lastAccess ? new Date(u.lastAccess).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : 'nunca'}</dd></div>
                      <div><dt className="text-slate-400">Renova / vence</dt><dd className={vencePerto ? 'text-amber-600 dark:text-amber-400 font-semibold' : 'text-slate-700 dark:text-zinc-300'}>{u.currentPeriodEnd ? fmtDiaCurto(u.currentPeriodEnd) : '—'}{vencePerto ? ` (${dias}d)` : ''}</dd></div>
                      <div className="col-span-2"><dt className="text-slate-400">Última localização</dt><dd className="text-slate-700 dark:text-zinc-300 break-words">{u.lastLocation || 'Não identificada'}</dd></div>
                    </dl>
                  </li>
                );
              })}
              {userMgmtData?.length === 0 && (
                <li className="px-4 py-10 text-center text-sm text-slate-500 dark:text-zinc-400">Nenhum usuário encontrado.</li>
              )}
            </ul>
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left text-sm whitespace-nowrap">
                <thead className="bg-slate-50 dark:bg-zinc-800/50 text-slate-500 dark:text-zinc-400 font-medium">
                  <tr>
                    <th className="px-6 py-4">Nome</th>
                    <th className="px-6 py-4">E-mail</th>
                    <th className="px-6 py-4">Etapa</th>
                    <th className="px-6 py-4">Origem</th>
                    <th className="px-6 py-4">Status</th>
                    <th className="px-6 py-4">Plano</th>
                    <th className="px-6 py-4">Ciclo</th>
                    <th className="px-6 py-4">Acessos/dia</th>
                    <th className="px-6 py-4">Último acesso</th>
                    <th className="px-6 py-4">Última localização</th>
                    <th className="px-6 py-4">Renova / Vence em</th>
                    <th className="px-6 py-4 text-right">Ações</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-zinc-800">
                  {userMgmtData?.map((u) => {
                    const statusLabel: Record<string, string> = {
                      active: 'Ativo',
                      past_due: 'Inadimplente',
                      canceled: 'Cancelado',
                      trialing: 'Trial',
                      inactive: 'Sem plano',
                    };
                    const statusStyle: Record<string, string> = {
                      active: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-400',
                      past_due: 'bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-400',
                      canceled: 'bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-400',
                      trialing: 'bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-400',
                      inactive: 'bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-400',
                    };
                    const cycleLabel: Record<string, string> = {
                      MONTHLY: 'Mensal',
                      SEMIANNUAL: 'Semestral',
                      ANNUAL: 'Anual',
                    };
                    const daysToExpire = u.currentPeriodEnd
                      ? Math.ceil((new Date(u.currentPeriodEnd).getTime() - Date.now()) / (1000 * 60 * 60 * 24))
                      : null;
                    const expireSoon = u.subscriptionStatus === 'active' && daysToExpire !== null && daysToExpire <= 15;

                    return (
                      <tr key={u.userId} className="hover:bg-slate-50 dark:hover:bg-zinc-800/30 transition-colors">
                        <td className="px-6 py-4 text-slate-900 dark:text-white font-medium">{u.nome || '—'}</td>
                        <td className="px-6 py-4 text-slate-600 dark:text-zinc-300">{u.email}</td>
                        <td className="px-6 py-4 text-slate-600 dark:text-zinc-300">{u.etapa || '—'}</td>
                        <td className="px-6 py-4 text-slate-600 dark:text-zinc-300">
                          {u.origem ? `${u.origem === 'app' ? 'App' : 'Site'}${u.plataforma ? ` · ${u.plataforma}` : ''}` : '—'}
                        </td>
                        <td className="px-6 py-4">
                          <span className={cn(
                            "px-2.5 py-1 rounded-full text-[11px] font-bold uppercase tracking-wider",
                            statusStyle[u.subscriptionStatus] || statusStyle.inactive
                          )}>
                            {statusLabel[u.subscriptionStatus] || u.subscriptionStatus}
                          </span>
                        </td>
                        <td className="px-6 py-4 text-slate-600 dark:text-zinc-300 capitalize">{u.planId || '—'}</td>
                        <td className="px-6 py-4 text-slate-600 dark:text-zinc-300">
                          {u.billingCycle ? (cycleLabel[u.billingCycle] || u.billingCycle) : '—'}
                        </td>
                        <td className="px-6 py-4 text-slate-600 dark:text-zinc-300">
                          {u.avgAccessesPerDay > 0 ? `${u.avgAccessesPerDay.toFixed(1)}/dia` : '—'}
                        </td>
                        <td className="px-6 py-4 text-slate-600 dark:text-zinc-300">
                          {u.lastAccess
                            ? new Date(u.lastAccess).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' })
                            : 'Sem acesso registrado'}
                        </td>
                        <td className="px-6 py-4 text-slate-600 dark:text-zinc-300">
                          {u.lastLocation || 'Não identificada'}
                        </td>
                        <td className={cn(
                          "px-6 py-4 font-semibold",
                          expireSoon ? "text-amber-600 dark:text-amber-400" : "text-slate-600 dark:text-zinc-300"
                        )}>
                          {u.currentPeriodEnd ? new Date(u.currentPeriodEnd).toLocaleDateString('pt-BR') : '—'}
                          {expireSoon && <span className="ml-1 text-[10px] uppercase font-bold">({daysToExpire}d)</span>}
                        </td>
                        <td className="px-6 py-4 text-right">
                          <button
                            onClick={() => setDetailUser(u)}
                            title="Ver dados e gerenciar esta conta"
                            className="p-2 rounded-xl text-slate-400 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-500/10 transition-colors"
                          >
                            <SettingsIcon className="w-4 h-4" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                  {userMgmtData?.length === 0 && (
                    <tr>
                      <td colSpan={12} className="px-6 py-12 text-center text-slate-500 dark:text-zinc-400">
                        Nenhum usuário encontrado.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )
      )}

      <AnimatePresence>
        {detailUser && (
          <div className="fixed inset-0 z-[200] flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
              onClick={() => !deletingUser && setDetailUser(null)}
              className="absolute inset-0 bg-black/60 backdrop-blur-sm"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }} animate={{ opacity: 1, scale: 1, y: 0 }} exit={{ opacity: 0, scale: 0.95, y: 10 }}
              className="relative z-10 w-full max-w-md bg-white dark:bg-zinc-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-zinc-800 p-6"
            >
              <div className="flex items-start justify-between mb-5">
                <div className="min-w-0">
                  <p className="text-[10px] font-black uppercase tracking-widest text-blue-500 mb-1">Conta do usuário</p>
                  <h2 className="text-base font-black text-slate-900 dark:text-zinc-50 truncate flex items-center gap-2">
                    <Mail className="w-4 h-4 text-slate-400 shrink-0" /> {detailUser.email}
                  </h2>
                </div>
                <button
                  onClick={() => !deletingUser && setDetailUser(null)}
                  className="p-2 rounded-full hover:bg-slate-50 dark:hover:bg-zinc-800 text-slate-400 shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="space-y-3 text-sm">
                {[
                  { label: 'Status da assinatura', value: (() => {
                      const statusLabel: Record<string, string> = { active: 'Ativo', past_due: 'Inadimplente', canceled: 'Cancelado', trialing: 'Trial', inactive: 'Sem plano' };
                      return statusLabel[detailUser.subscriptionStatus] || detailUser.subscriptionStatus;
                    })() },
                  { label: 'Plano', value: detailUser.planId || '—' },
                  { label: 'Ciclo de cobrança', value: (() => {
                      const cycleLabel: Record<string, string> = { MONTHLY: 'Mensal', SEMIANNUAL: 'Semestral', ANNUAL: 'Anual' };
                      return detailUser.billingCycle ? (cycleLabel[detailUser.billingCycle] || detailUser.billingCycle) : '—';
                    })() },
                  { label: 'Renova / vence em', value: detailUser.currentPeriodEnd ? new Date(detailUser.currentPeriodEnd).toLocaleDateString('pt-BR') : '—' },
                  { label: 'Cadastrado em', value: detailUser.createdAt ? new Date(detailUser.createdAt).toLocaleDateString('pt-BR') : '—' },
                  { label: 'Acessos/dia (30d)', value: detailUser.avgAccessesPerDay > 0 ? `${detailUser.avgAccessesPerDay.toFixed(1)}/dia` : 'Sem acesso registrado' },
                  { label: 'Última vez que abriu o app', value: detailUser.lastAccess
                      ? new Date(detailUser.lastAccess).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' })
                      : 'Sem acesso registrado' },
                  { label: 'Última localização', value: lastLocation || 'Não identificada' },
                ].map((row) => (
                  <div key={row.label} className="flex items-center justify-between gap-4 py-2 border-b border-slate-50 dark:border-zinc-800 last:border-0">
                    <span className="text-slate-400 dark:text-zinc-500 font-bold text-[11px] uppercase tracking-wide">{row.label}</span>
                    <span className="text-slate-900 dark:text-zinc-100 font-semibold text-right">{row.value}</span>
                  </div>
                ))}
              </div>

              {devices.length > 0 && (
                <div className="mt-4 pt-4 border-t border-slate-100 dark:border-zinc-800">
                  <p className="text-slate-400 dark:text-zinc-500 font-bold text-[11px] uppercase tracking-wide mb-2">
                    Dispositivos usados {devices.length > 1 ? `(${devices.length})` : ''}
                  </p>
                  <div className="space-y-1.5">
                    {devices.map((d) => (
                      <div key={d.label} className="flex items-center justify-between gap-3 text-xs">
                        <span className="text-slate-700 dark:text-zinc-300 font-semibold">{d.label}</span>
                        <span className="text-slate-400 dark:text-zinc-500 shrink-0">
                          {new Date(d.lastSeen).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit' })}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="mt-6 pt-5 border-t border-slate-100 dark:border-zinc-800">
                <div className="flex items-start gap-2 mb-3 text-[11px] text-slate-400 dark:text-zinc-500 leading-relaxed">
                  <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  Excluir cancela a assinatura no Asaas (se houver) e apaga a conta e todos os dados dela pra sempre.
                </div>
                <button
                  onClick={() => handleDeleteUser(detailUser)}
                  disabled={deletingUser}
                  className="w-full flex items-center justify-center gap-2 py-3 rounded-2xl bg-red-500 hover:bg-red-600 text-white text-xs font-black uppercase tracking-widest transition-all active:scale-[0.98] disabled:opacity-50 shadow-lg shadow-red-500/20"
                >
                  {deletingUser ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                  {deletingUser ? 'Excluindo...' : 'Excluir usuário'}
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

    </div>
  );
}
