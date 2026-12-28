import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate, useLocation, Link } from "react-router-dom";
import { Search, MapPin, Building2, Trash2, ChevronRight, Plus, Loader2, FileUp, X, ChevronDown, Users, BellOff, Network, CheckSquare } from 'lucide-react';
import { supabase, logAudit } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { useSettings } from '../contexts/SettingsContext';
import { useSync } from '../contexts/SyncContext';
import { useClients } from '../hooks/useClients';
import { syncQueue } from '../lib/syncQueue';
import { cn, useDebounce, toTitleCase, localISODate } from '../lib/utils';
import { AnimatePresence, motion } from 'framer-motion';
import { toast } from 'sonner';
import { parseFileForCnpjs } from '../lib/clientImport';
import { getHighPrecisionCoordinates } from '../lib/geminiGeocoding';
import { enqueueGeocodeBackfill } from '../lib/geocodeBackfill';
import { lookupCnpj, geocodingExtra } from '../lib/cnpjLookup';
import { Client, Alert, Order } from '../types';
import { useQueryClient } from '@tanstack/react-query';
import { EmptyState, PageHeader, Skeleton, useConfirm } from '../components/ui';
import { useModalEsc } from '../hooks/useModalEsc';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { posthog } from '../lib/posthog';
import ClientImportModal from '../components/ClientImportModal';
import { ExportLeadsButton } from '../components/ExportLeadsButton';
import TourArrow from '../components/TourArrow';
import RedesView from '../components/RedesView';
import NetworkAssignModal from '../components/NetworkAssignModal';
import { useAssignNetwork } from '../hooks/useAssignNetwork';
import { existingNetworks } from '../lib/redes';
import { clientGroupKey } from '../lib/clientAlerts';
import { CLIENT_SEARCH_FIELDS, matchesClientSearch, type ClientSearchField } from '../lib/clientSearch';

/** Iniciais para o avatar da lista. `name.substring(0,2)` transformava
 *  "5 Irmãos Matieli" em "5", "57.571.186 Isabel Aparecida" em "57" e
 *  "A. Da Silva" em "A." — pega as iniciais das palavras com letra. */
function iniciaisDoCliente(nome?: string | null): string {
  const palavras = (nome || "")
    .split(/\s+/)
    .map((p) => p.replace(/[^\p{L}]/gu, ""))
    .filter(Boolean);
  if (palavras.length === 0) return "?";
  if (palavras.length === 1) return palavras[0].slice(0, 2).toUpperCase();
  return (palavras[0][0] + palavras[1][0]).toUpperCase();
}

export default function CRMPage() {
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const { settings } = useSettings();
  const { isOnline } = useSync();
  const navigate = useNavigate();
  const location = useLocation();
  const confirm = useConfirm();
  const [activeTab, setActiveTab] = useState<'Todos' | 'Alerta' | 'Crítico' | 'Inativo'>('Todos');
  // Filtro por representada nas abas de alerta — "" = todas.
  const [companyFilter, setCompanyFilter] = useState('');
  const { data: clients = [], isLoading: loading, isFetching: loadingAlerts, dismissAlert } = useClients();
  const [searchTerm, setSearchTerm] = useState('');
  // Campo em que a busca procura: um de cada vez (nome, cidade ou CNPJ), nunca os três juntos.
  const [searchField, setSearchField] = useState<ClientSearchField>('nome');
  // Visão "Redes" e seleção em lote (definir rede de vários CDs de uma vez)
  const [view, setView] = useState<'clientes' | 'redes'>('clientes');
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [isNetworkModalOpen, setIsNetworkModalOpen] = useState(false);
  const { assign: assignNetwork, saving: savingNetwork } = useAssignNetwork();
  // Nas abas de alerta (Alerta/Crítico/Inativo), cada rede fica recolhida num
  // card só por padrão — expande pra ver os CNPJs de dentro dela.
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const toggleGroupExpanded = (key: string) => setExpandedGroups(prev => {
    const next = new Set(prev);
    next.has(key) ? next.delete(key) : next.add(key);
    return next;
  });
  const toggleSelected = (id: string) => setSelectedIds(prev => {
    const next = new Set(prev);
    next.has(id) ? next.delete(id) : next.add(id);
    return next;
  });
  const exitSelection = () => { setSelecting(false); setSelectedIds(new Set()); };
  const debouncedSearchTerm = useDebounce(searchTerm, 200);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const tab = params.get("tab");
    if (tab === "Alerta") setActiveTab("Alerta");
    else if (tab === "Critico" || tab === "Crítico") setActiveTab("Crítico");
    else if (tab === "Inativo") setActiveTab("Inativo");
  }, [location.search]);

  // Veio do checklist "Primeiros passos" pedindo pra apontar o botão certo —
  // limpa o state em seguida pra não reaparecer num back/reload.
  const [tourTarget, setTourTarget] = useState<string | null>(null);
  useEffect(() => {
    const target = (location.state as { tourTarget?: string } | null)?.tourTarget;
    if (target) {
      setTourTarget(target);
      navigate(location.pathname + location.search, { replace: true, state: null });
    }
  }, [location.state]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const addClientPanelRef = useRef<HTMLDivElement>(null);

  // Import Modal/State
  const [isImporting, setIsImporting] = useState(false);
  const [isAddingClient, setIsAddingClient] = useState(false);
  const [newCnpj, setNewCnpj] = useState("");
  const [isSearchingCnpj, setIsSearchingCnpj] = useState(false);
  const [importStats, setImportStats] = useState({ current: 0, total: 0 });
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);

  useModalEsc(() => { if (!isSearchingCnpj) setIsAddingClient(false); }, isAddingClient);
  useFocusTrap(addClientPanelRef, isAddingClient);

  // Pagination for performance on mobile
  const [displayLimit, setDisplayLimit] = useState(40);

  useEffect(() => {
    logAudit('ACCESS_CLIENT_LIST');
  }, [user]);

  useEffect(() => {
    setDisplayLimit(40);
  }, [debouncedSearchTerm, searchField, activeTab, companyFilter]);

  // Some sozinho se trocar de aba e a representada escolhida não tiver
  // mais alerta ali — evita ficar com um filtro "preso" mostrando lista vazia.
  useEffect(() => {
    setCompanyFilter('');
  }, [activeTab]);

  /** Representadas com pelo menos um alerta ativo agora — pra popular o
   *  filtro. Olha todas as representadas (não só as da aba atual) porque o
   *  <select> precisa listar todas; o filtro em si é aplicado abaixo. */
  const availableCompanies = useMemo(() => {
    const set = new Set<string>();
    (clients || []).forEach((c) => c.alerts?.forEach((a: Alert) => set.add(a.company)));
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [clients]);

  const filteredClients = useMemo(() => {
    const result = (clients || []).filter(c => {
      if (!matchesClientSearch(c, debouncedSearchTerm, searchField)) return false;

      if (activeTab === 'Todos' && !companyFilter) return true;
      return c.alerts?.some((a: Alert) =>
        (activeTab === 'Todos' || a.type === activeTab) &&
        (!companyFilter || a.company === companyFilter)
      );
    });

    return result.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  }, [clients, debouncedSearchTerm, searchField, activeTab, companyFilter]);

  const displayClients = useMemo(() => {
    return filteredClients.slice(0, displayLimit);
  }, [filteredClients, displayLimit]);

  /** Nas abas de alerta, agrupa cadastros da mesma rede/nome num único card —
   *  o alerta já é calculado por grupo (useClients/computeClientAlerts), então
   *  listar cada CNPJ da mesma rede separado só repetia o mesmo aviso uma vez
   *  por filial (ex.: "Rede Campos" com 8 CDs aparecia 8 vezes). Na aba
   *  "Todos" continua uma linha por cadastro — é o diretório completo. */
  const alertGroups = useMemo(() => {
    if (activeTab === 'Todos') return null;
    const map = new Map<string, Client[]>();
    filteredClients.forEach((c) => {
      const key = clientGroupKey(c);
      const arr = map.get(key) || [];
      arr.push(c);
      map.set(key, arr);
    });
    return Array.from(map.entries())
      .map(([key, members]) => ({ key, members }))
      .sort((a, b) => (a.members[0].name || '').localeCompare(b.members[0].name || ''));
  }, [filteredClients, activeTab]);

  const displayGroups = useMemo(() => {
    if (!alertGroups) return null;
    return alertGroups.slice(0, displayLimit);
  }, [alertGroups, displayLimit]);

  const totalRows = alertGroups ? alertGroups.length : filteredClients.length;

  /** Conta por aba: entidades reais (redes contam uma vez), não CNPJs duplicados. */
  const countForTab = (tab: 'Todos' | 'Alerta' | 'Crítico' | 'Inativo') => {
    if (tab === 'Todos') return clients.length;
    const keys = new Set<string>();
    clients.forEach((c) => { if (c.alerts?.some((a: Alert) => a.type === tab)) keys.add(clientGroupKey(c)); });
    return keys.size;
  };

  const handleDeleteClient = async (id: string) => {
    if (!(await confirm({ title: 'Excluir cliente', message: 'Deseja realmente excluir este cliente? Todos os pedidos associados serão mantidos, mas o vínculo será perdido.' }))) return;
    
    if (!isOnline) {
        syncQueue.enqueue('clients', 'DELETE', null, id);
        queryClient.invalidateQueries({ queryKey: ['clients'] });
        toast.success('Cliente removido offline.');
        return;
    }

    try {
      const { error } = await supabase.from('clients').delete().eq('id', id).eq('user_id', user?.id);
      if (error) throw error;
      queryClient.invalidateQueries({ queryKey: ['clients'] });
      toast.success('Cliente removido com sucesso.');
    } catch (err) {
      console.error('Delete Error:', err);
      toast.error('Erro ao remover cliente.');
    }
  };

  const handleDismissAlert = async (client: Client, alert: Alert) => {
    if (!isOnline) {
      toast.error('Ignorar aviso precisa de internet.');
      return;
    }
    if (!(await confirm({
      title: 'Ignorar aviso',
      message: `O aviso de ${alert.company} para ${toTitleCase(client.name || '')} não vai mais aparecer, a menos que ele compre de novo dessa representada.`,
    }))) return;

    try {
      await dismissAlert(client, alert);
      toast.success('Aviso ignorado.');
    } catch (err) {
      console.error('Dismiss alert error:', err);
      toast.error('Erro ao ignorar o aviso.');
    }
  };

  const handleAddClient = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCnpj || !user) return;

    setIsSearchingCnpj(true);
    const toastId = toast.loading("Buscando dados do CNPJ...");

    try {
      const cleanCnpj = newCnpj.replace(/\D/g, "");
      const found = await lookupCnpj(cleanCnpj);

      if (!found) {
        toast.error("Não consegui consultar o CNPJ agora (serviço fora do ar). Tente de novo em alguns segundos.");
        setIsSearchingCnpj(false);
        toast.dismiss(toastId);
        return;
      }

      // Nunca salva "sem nome": razão social → nome fantasia → o próprio CNPJ.
      const nomeCliente = found.name || found.nomeFantasia || `CNPJ ${cleanCnpj.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, "$1.$2.$3/$4-$5")}`;
      if (!found.name) {
        toast.warning("O CNPJ foi encontrado, mas a Receita não devolveu a razão social. Confira o nome do cliente depois.");
      }
      const clientData = { name: nomeCliente, city: found.city, address: found.address };

      const coords = await getHighPrecisionCoordinates(clientData.address, clientData.name, cleanCnpj, geocodingExtra(found));

      const newClientData = {
        user_id: user.id,
        name: clientData.name,
        nome_fantasia: found.nomeFantasia || null,
        cnpj: cleanCnpj,
        city: clientData.city,
        state: found.state || null,
        address: clientData.address,
        lat: coords?.lat || null,
        lng: coords?.lng || null,
        status: "Ativo",
        last_contact: localISODate()
      };

      if (!isOnline) {
        const optimisticId = crypto.randomUUID();
        syncQueue.enqueue('clients', 'INSERT', { ...newClientData, id: optimisticId });
        queryClient.setQueryData(['clients', user.id], (old: Client[] | undefined) =>
          old ? [...old, { ...newClientData, id: optimisticId }] : old
        );
        toast.success("Cliente salvo localmente (Offline).", { id: toastId });
        setIsAddingClient(false);
        setNewCnpj("");
      } else {
        const { data: created, error } = await supabase.from("clients").insert([newClientData]).select().single();
        if (error) throw error;
        if (!coords && created) enqueueGeocodeBackfill(user.id, [created.id]);
        toast.success("Cliente adicionado com sucesso!", { id: toastId });
        posthog.capture('client_added');
        // Sem isso, o cliente recém-criado só aparecia na lista depois de um
        // sync manual ou reload — o comentário antigo aqui ("React Query vai
        // atualizar sozinho") estava errado, nada disparava esse refetch.
        queryClient.invalidateQueries({ queryKey: ['clients'] });
        setIsAddingClient(false);
        setNewCnpj("");
      }
    } catch (err) {
      console.error("Add Client Error:", err);
      toast.error("Erro ao adicionar cliente: " + (err instanceof Error ? err.message : 'Erro desconhecido'), { id: toastId });
    } finally {
      setIsSearchingCnpj(false);
    }
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !user) return;

    // Importação depende de APIs externas (CNPJ, geocodificação) e do Storage
    // pra guardar o arquivo original — nada disso funciona offline. Sem essa
    // guarda, ficava tudo silenciosamente pulando linha por linha e no fim
    // mostrava "Importação concluída! 0 novos clientes", que lê como sucesso.
    if (!isOnline) {
      toast.error('Importação de clientes precisa de internet.');
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    setIsImporting(true);
    const toastId = toast.loading('Processando arquivo via IA...');

    try {
      const cnpjs = await parseFileForCnpjs(file);
      
      const importPath = `${user.id}/imports/${Date.now()}_${file.name.replace(/\s+/g, '_')}`;
      await supabase.storage.from('client_vault').upload(importPath, file);
      if (cnpjs.length === 0) {
        toast.error('Nenhum CNPJ detectado no arquivo.');
        setIsImporting(false);
        toast.dismiss(toastId);
        return;
      }

      const processedLocal = new Set<string>();
      const uniqueCnpjs = cnpjs.filter(cnpj => {
        if (processedLocal.has(cnpj)) return false;
        processedLocal.add(cnpj);
        return true;
      });

      setImportStats({ current: 0, total: uniqueCnpjs.length });
      toast.loading(`Importando ${uniqueCnpjs.length} potenciais clientes...`, { id: toastId });

      let importedCount = 0;
      const chunkSize = 5;

      for (let i = 0; i < uniqueCnpjs.length; i += chunkSize) {
        const chunk = uniqueCnpjs.slice(i, i + chunkSize);
        
        const chunkPromises = chunk.map(async (cnpj) => {
          try {
            const found = await lookupCnpj(cnpj);
            const clientData = found
              ? {
                  name: found.name || found.nomeFantasia || `CNPJ ${cnpj.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, "$1.$2.$3/$4-$5")}`,
                  nome_fantasia: found.nomeFantasia || null,
                  city: found.city,
                  address: found.address,
                }
              : { name: `Cliente ${cnpj.substring(0, 4)}`, nome_fantasia: null, city: "", address: "" };

            const coords = await getHighPrecisionCoordinates(clientData.address, clientData.name, cnpj);

            let clientId = null;
            const existing = clients.find(c => c.cnpj === cnpj);

            if (existing) {
              clientId = existing.id;
            } else {
              const { data, error: insertError } = await supabase.from('clients').insert([{
                user_id: user.id,
                name: clientData.name,
                nome_fantasia: clientData.nome_fantasia,
                cnpj: cnpj,
                city: clientData.city,
                address: clientData.address,
                lat: coords?.lat || null,
                lng: coords?.lng || null,
                status: 'Ativo',
                last_contact: localISODate()
              }]).select('id').single();
              
              if (!insertError && data) {
                clientId = data.id;
                importedCount++;
              }
            }

            if (clientId) {
              await supabase.from('orders').insert([{
                user_id: user.id,
                client_id: clientId,
                category: "Lista Importada",
                value: 0,
                file_path: importPath,
                file_name: file.name
              }]);
            }
          } catch (err) {
            console.error('Import Step Error for CNPJ:', cnpj, err);
          } finally {
            setImportStats(prev => ({ ...prev, current: prev.current + 1 }));
          }
        });

        await Promise.allSettled(chunkPromises);

        const processedSoFar = Math.min(i + chunk.length, uniqueCnpjs.length);
        toast.loading(`Importando ${processedSoFar}/${uniqueCnpjs.length} clientes...`, { id: toastId });
      }

      toast.success(`Importação concluída! ${importedCount} novos clientes adicionados.`, { id: toastId });
      queryClient.invalidateQueries({ queryKey: ['clients'] });
    } catch (err) {
      toast.error('Erro na Importação: ' + (err instanceof Error ? err.message : 'Erro desconhecido'), { id: toastId });
    } finally {
      setIsImporting(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  return (
    <div className="h-[calc(100dvh-2rem)] flex flex-col">
      <PageHeader
        icon={Users}
        title="Clientes"
        subtitle={`${clients.length} na carteira`}
        actions={
          <>
            <div className="flex flex-col gap-1.5 flex-1 sm:flex-none">
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                <input
                  type="text"
                  inputMode={searchField === 'cnpj' ? 'numeric' : 'text'}
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder={CLIENT_SEARCH_FIELDS.find((f) => f.id === searchField)?.placeholder}
                  aria-label={`Buscar cliente por ${searchField}`}
                  className="pl-10 pr-4 py-2.5 bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-2xl text-xs w-full sm:w-72 outline-none focus:ring-2 focus:ring-emerald-500 font-bold"
                />
              </div>
              <div role="group" aria-label="Buscar em" className="flex gap-1 p-0.5 bg-slate-100 dark:bg-zinc-800 rounded-xl self-start">
                {CLIENT_SEARCH_FIELDS.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setSearchField(f.id)}
                    aria-pressed={searchField === f.id}
                    className={cn(
                      'px-3 py-1 rounded-lg text-[10px] font-black uppercase tracking-widest transition-colors',
                      searchField === f.id
                        ? 'bg-white dark:bg-zinc-900 text-emerald-600 shadow-sm'
                        : 'text-slate-500 dark:text-zinc-400 hover:text-slate-700 dark:hover:text-zinc-200'
                    )}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>
            <input type="file" ref={fileInputRef} onChange={handleImportFile} className="hidden" accept=".pdf,.xlsx,.xls,.txt,image/*" />
            <button
              data-tour="novo-cliente"
              onClick={() => setIsAddingClient(true)}
              className="px-5 py-2.5 bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 border border-slate-200 dark:border-zinc-700 rounded-2xl text-[10px] font-black uppercase tracking-widest shadow-sm hover:bg-slate-50 dark:hover:bg-zinc-700 transition-all flex items-center justify-center gap-2"
            >
              <Plus className="w-4 h-4" />
              Novo Cliente
            </button>
            <button
              onClick={() => setIsImportModalOpen(true)}
              className="px-5 py-2.5 bg-emerald-600 text-white rounded-2xl text-[10px] font-black uppercase tracking-widest shadow-lg shadow-emerald-500/20 hover:bg-emerald-700 active:scale-95 transition-all flex items-center justify-center gap-2"
            >
              <FileUp className="w-4 h-4" />
              Importar Clientes
            </button>
            <ExportLeadsButton leads={clients} userName={user?.email} />
          </>
        }
      />
      <div className="flex-1 bg-white dark:bg-zinc-900 rounded-3xl border border-slate-200 dark:border-zinc-800 flex flex-col min-h-0 ring-1 ring-slate-200/80 shadow-none overflow-hidden relative">
        <div className="px-4 pt-3 flex items-center gap-2">
          <div className="flex bg-slate-100 dark:bg-zinc-800 rounded-full p-0.5">
            {([['clientes', 'Clientes', Users], ['redes', 'Redes', Network]] as const).map(([key, label, Icon]) => (
              <button
                key={key}
                onClick={() => { setView(key); if (key === 'redes') exitSelection(); }}
                className={cn("px-4 py-1.5 rounded-full text-xs font-black flex items-center gap-1.5 transition-all", view === key ? "bg-slate-900 text-white dark:bg-zinc-100 dark:text-zinc-900" : "text-slate-500")}
              >
                <Icon className="w-3.5 h-3.5" /> {label}
              </button>
            ))}
          </div>
          {view === 'clientes' && (
            <button
              onClick={() => (selecting ? exitSelection() : setSelecting(true))}
              className={cn("ml-auto px-3.5 py-1.5 rounded-full text-xs font-black flex items-center gap-1.5 border transition-all", selecting ? "bg-emerald-600 text-white border-emerald-600" : "text-slate-500 border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800")}
            >
              <CheckSquare className="w-3.5 h-3.5" /> {selecting ? 'Cancelar seleção' : 'Selecionar'}
            </button>
          )}
        </div>
        {view === 'clientes' && (
        <div className="px-4 py-3 border-b dark:border-zinc-850 bg-slate-50/50 dark:bg-zinc-950/20 flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2 overflow-x-auto no-scrollbar">
            {(['Todos', 'Alerta', 'Crítico', 'Inativo'] as const).map(tab => (
              <button
                key={tab}
                onClick={() => setActiveTab(tab)}
                className={`px-4 py-1.5 rounded-full text-xs font-black transition-all whitespace-nowrap ${activeTab === tab ? "bg-slate-900 text-white" : "text-slate-500 hover:bg-slate-100"}`}
              >
                {tab} <span className="ml-1 opacity-50">({countForTab(tab)})</span>
              </button>
            ))}
          </div>
          {loadingAlerts && (
             <div className="flex items-center gap-2">
                <Loader2 className="w-3 h-3 animate-spin text-emerald-600" />
                <span className="text-[9px] font-black uppercase text-emerald-600/60 tracking-widest">Sincronizando Alertas...</span>
             </div>
          )}
          {/* Numa linha própria (não dentro da faixa de abas que rola pro lado):
              no mobile, dentro da faixa das abas o filtro ficava fora da área
              visível, sem indicação de que dava pra rolar até ele. */}
          {activeTab !== 'Todos' && availableCompanies.length > 1 && (
            <select
              value={companyFilter}
              onChange={(e) => setCompanyFilter(e.target.value)}
              aria-label="Filtrar alertas por representada"
              className="w-full sm:w-auto sm:ml-auto px-3 py-1.5 bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-full text-[11px] font-black outline-none"
            >
              <option value="">Todas as representadas</option>
              {availableCompanies.map((comp) => <option key={comp} value={comp}>{comp}</option>)}
            </select>
          )}
        </div>
        )}
        {selecting && view === 'clientes' && (
          <div className="px-4 py-2.5 border-b border-emerald-200 dark:border-emerald-900/40 bg-emerald-50 dark:bg-emerald-500/10 flex items-center gap-3 text-xs font-black">
            <span className="text-emerald-700 dark:text-emerald-400">{selectedIds.size} selecionado{selectedIds.size === 1 ? '' : 's'}</span>
            <button onClick={() => setSelectedIds(new Set(filteredClients.map(c => c.id)))} className="text-slate-500 hover:text-emerald-700 underline">Selecionar todos ({filteredClients.length})</button>
            {selectedIds.size > 0 && <button onClick={() => setSelectedIds(new Set())} className="text-slate-500 hover:text-emerald-700 underline">Limpar</button>}
            <button
              onClick={() => setIsNetworkModalOpen(true)}
              disabled={selectedIds.size === 0}
              className="ml-auto px-4 py-1.5 bg-emerald-600 text-white rounded-full uppercase tracking-wide text-[10px] disabled:opacity-40 hover:bg-emerald-700"
            >
              Definir rede
            </button>
          </div>
        )}
        <div className="flex-1 overflow-y-auto custom-scrollbar">
           {view === 'redes' ? (
              <RedesView clients={clients} />
           ) : loading ? (
              <div className="flex flex-col divide-y divide-slate-50 dark:divide-zinc-800/50">
                {Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="flex items-center gap-4 p-5">
                    <Skeleton className="w-11 h-11 rounded-2xl shrink-0" />
                    <div className="flex-1 space-y-2">
                      <Skeleton className="h-3.5 w-1/3" />
                      <Skeleton className="h-3 w-1/4" />
                    </div>
                    <Skeleton className="h-6 w-16 rounded-full" />
                  </div>
                ))}
              </div>
           ) : (
              <div className="flex flex-col">
                 {/* Cada linha é um Link de verdade, não uma <div> com onClick:
                     assim dá para chegar no cliente pelo Tab, abrir em nova aba
                     com Ctrl+clique e o leitor de tela anuncia como link. */}
                 {(() => {
                   const renderClientRow = (client: Client) => (
                    <Link
                      key={client.id}
                      to={`/dashboard/clientes/${client.id}`}
                      onClick={selecting ? (e) => { e.preventDefault(); toggleSelected(client.id); } : undefined}
                      className={cn("p-4 cursor-pointer transition-colors hover:bg-slate-50/80 dark:hover:bg-zinc-800/40 border-b border-slate-100 dark:border-zinc-800/60 flex items-center gap-4 group", selecting && selectedIds.has(client.id) && "bg-emerald-50/70 dark:bg-emerald-500/10")}
                    >
                       {selecting && (
                          <input type="checkbox" checked={selectedIds.has(client.id)} readOnly tabIndex={-1} aria-label={`Selecionar ${client.name}`} className="w-4 h-4 accent-emerald-600 shrink-0 pointer-events-none" />
                       )}
                       <div className="w-10 h-10 rounded-xl flex items-center justify-center text-xs font-black uppercase bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 shrink-0">
                          {iniciaisDoCliente(client.name)}
                       </div>
                       <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                             <p className="text-sm font-black text-slate-900 dark:text-zinc-100 normal-case truncate pr-1">{toTitleCase(client.name || "")}</p>
                             {client.alerts && client.alerts.length > 0 && (
                               <span className="flex gap-1 shrink-0">
                                 {client.alerts.filter((a: Alert) => (activeTab === 'Todos' || a.type === activeTab) && (!companyFilter || a.company === companyFilter)).slice(0, 1).map((a: Alert, i: number) => (
                                   <span key={i} className={cn("pl-2 pr-1 py-0.5 rounded-md text-[8px] font-black uppercase border flex items-center gap-1", a.type === 'Inativo' ? 'bg-red-50 text-red-600 border-red-100 dark:bg-red-950/30 dark:border-red-900/40' : a.type === 'Crítico' ? 'bg-orange-50 text-orange-600 border-orange-100 dark:bg-orange-950/30 dark:border-orange-900/40' : 'bg-amber-50 text-amber-600 border-amber-100 dark:bg-amber-950/30 dark:border-amber-900/40') }>
                                     <span className="opacity-60">{a.company}</span> <span className="w-1 h-1 rounded-full bg-current opacity-30" /> <span>{a.type}: {a.days}D</span>
                                     <button
                                       onClick={(e) => { e.stopPropagation(); handleDismissAlert(client, a); }}
                                       title={`Ignorar aviso de ${a.company} para este cliente`}
                                       className="ml-0.5 p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 opacity-60 hover:opacity-100 transition-opacity"
                                     >
                                       <BellOff className="w-2.5 h-2.5" />
                                     </button>
                                   </span>
                                 ))}
                               </span>
                             )}
                          </div>
                          {client.nome_fantasia && client.nome_fantasia.toLowerCase() !== (client.name || "").toLowerCase() && (
                            <p className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400 truncate mt-0.5" title="Nome fantasia">
                              {toTitleCase(client.nome_fantasia)}
                            </p>
                          )}
                          <div className="flex items-center gap-2 mt-0.5">
                             <span className="px-1.5 py-0.5 bg-slate-100 dark:bg-zinc-800 text-[8px] font-bold text-slate-500 dark:text-zinc-400 rounded-md uppercase whitespace-nowrap tracking-widest">
                                {client.cnpj || 'Sem CNPJ'}
                             </span>
                             {client.network_name && (
                               <span className="px-1.5 py-0.5 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 text-[8px] font-black rounded-md uppercase whitespace-nowrap tracking-widest flex items-center gap-1" title="Rede">
                                 <Network className="w-2.5 h-2.5" />{client.network_name}
                               </span>
                             )}
                             <p className="text-[10px] text-slate-400 dark:text-zinc-500 truncate uppercase font-bold tracking-tight">
                                {client.city ? `📍 ${client.city}` : 'Cidade não informada'}
                             </p>
                             {client.alerts && client.alerts.length > 0 && (
                               <span className={cn(
                                 "text-[10px] font-black uppercase tracking-tight px-2 py-0.5 rounded-full shrink-0",
                                 client.alerts[0].type === 'Crítico' ? "bg-red-50 text-red-600 dark:bg-red-950/30 dark:text-red-500" :
                                 client.alerts[0].type === 'Inativo' ? "bg-slate-100 text-slate-500 dark:bg-zinc-800 dark:text-zinc-400" :
                                 "bg-amber-50 text-amber-600 dark:bg-amber-950/30 dark:text-amber-500"
                               )}>
                                 {client.alerts[0].days}d sem comprar
                               </span>
                             )}
                          </div>
                       </div>
                       <div className="flex items-center gap-2 shrink-0">
                          <button
                            onClick={(e) => { e.preventDefault(); e.stopPropagation(); handleDeleteClient(client.id); }}
                            aria-label={`Excluir ${client.name}`}
                            className="p-2 hover-reveal hover:bg-red-50 dark:hover:bg-red-950/20 text-red-500 rounded-lg transition-all"
                          >
                             <Trash2 className="w-4 h-4" />
                          </button>
                          <ChevronRight className="w-4 h-4 text-slate-300 group-hover:text-emerald-500 transition-colors" />
                       </div>
                    </Link>
                   );

                   if (!displayGroups) return displayClients.map(renderClientRow);

                   return displayGroups.map(({ key, members }) => {
                     if (members.length === 1) return renderClientRow(members[0]);
                     const rep = members[0];
                     const alert = rep.alerts?.find((a: Alert) => a.type === activeTab && (!companyFilter || a.company === companyFilter))
                       || rep.alerts?.find((a: Alert) => !companyFilter || a.company === companyFilter);
                     const isExpanded = expandedGroups.has(key);
                     const groupLabel = rep.network_name ? `Rede ${rep.network_name}` : toTitleCase(rep.name || '');
                     return (
                       <div key={key} className="border-b border-slate-100 dark:border-zinc-800/60">
                         <button
                           onClick={() => toggleGroupExpanded(key)}
                           aria-expanded={isExpanded}
                           className="w-full p-4 flex items-center gap-4 text-left hover:bg-slate-50/80 dark:hover:bg-zinc-800/40 transition-colors"
                         >
                           <div className="w-10 h-10 rounded-xl flex items-center justify-center bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 ring-1 ring-emerald-200 dark:ring-emerald-900/40 shrink-0">
                             <Network className="w-5 h-5" />
                           </div>
                           <div className="flex-1 min-w-0">
                             <p className="text-sm font-black text-slate-900 dark:text-zinc-100 normal-case truncate">{groupLabel}</p>
                             <p className="text-[10px] text-slate-400 dark:text-zinc-500 uppercase font-bold tracking-tight mt-0.5">
                               {members.length} CNPJ{members.length === 1 ? '' : 's'} nesta rede
                             </p>
                           </div>
                           {alert && (
                             <span className={cn(
                               "text-[10px] font-black uppercase tracking-tight px-2 py-0.5 rounded-full shrink-0",
                               alert.type === 'Crítico' ? "bg-red-50 text-red-600 dark:bg-red-950/30 dark:text-red-500" :
                               alert.type === 'Inativo' ? "bg-slate-100 text-slate-500 dark:bg-zinc-800 dark:text-zinc-400" :
                               "bg-amber-50 text-amber-600 dark:bg-amber-950/30 dark:text-amber-500"
                             )}>
                               {alert.days}d sem comprar
                             </span>
                           )}
                           <ChevronDown className={cn("w-4 h-4 text-slate-300 transition-transform shrink-0", isExpanded && "rotate-180")} />
                         </button>
                         {isExpanded && (
                           <div className="bg-slate-50/40 dark:bg-zinc-950/20">
                             {members.map(renderClientRow)}
                           </div>
                         )}
                       </div>
                     );
                   });
                 })()}
                 {totalRows > displayLimit && (
                    <button
                      onClick={() => setDisplayLimit(prev => prev + 40)}
                      className="w-full py-8 text-[11px] font-black uppercase tracking-widest text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-500/5 transition-all flex items-center justify-center gap-3 border-t border-slate-100 dark:border-zinc-850"
                    >
                       <ChevronDown className="w-4 h-4" />
                       Carregar mais ({totalRows - displayLimit} restantes)
                    </button>
                 )}
                 {filteredClients.length === 0 && (
                    clients.length === 0 ? (
                      <EmptyState
                        icon={Building2}
                        title="Sua carteira começa aqui"
                        description="Cadastre seu primeiro cliente pelo CNPJ — buscamos os dados da empresa automaticamente."
                        actionLabel="Cadastrar primeiro cliente →"
                        onAction={() => setIsAddingClient(true)}
                      />
                    ) : (
                      <div className="p-12 text-center opacity-40">
                        <Building2 className="w-12 h-12 mx-auto mb-4 text-slate-300" />
                        <p className="text-sm font-black uppercase tracking-widest">Nenhum cliente encontrado</p>
                      </div>
                    )
                 )}
              </div>
           )}
        </div>
      </div>
      <AnimatePresence>
        {isAddingClient && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0 }} 
              animate={{ opacity: 1 }} 
              exit={{ opacity: 0 }}
              onClick={() => !isSearchingCnpj && setIsAddingClient(false)}
              className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm"
            />
            <motion.div
              ref={addClientPanelRef}
              role="dialog"
              aria-modal="true"
              aria-label="Novo Cliente"
              tabIndex={-1}
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="relative w-full max-w-md bg-white dark:bg-zinc-900 rounded-[32px] border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden outline-none"
            >
              <div className="p-8">
                <div className="flex items-center justify-between mb-8">
                  <h3 className="text-xl font-black text-slate-900 dark:text-zinc-100 uppercase tracking-tight">Novo Cliente</h3>
                  <button 
                    onClick={() => setIsAddingClient(false)}
                    disabled={isSearchingCnpj}
                    className="p-2 hover:bg-slate-100 dark:hover:bg-zinc-800 rounded-xl transition-all"
                  >
                    <X className="w-5 h-5 text-slate-400" />
                  </button>
                </div>
                <form onSubmit={handleAddClient} className="space-y-6">
                  <div>
                    <label className="block text-[10px] font-black text-slate-400 uppercase tracking-widest mb-2 ml-1">CNPJ da Empresa</label>
                    <input 
                      type="text"
                      value={newCnpj}
                      onChange={(e) => setNewCnpj(e.target.value)}
                      placeholder="00.000.000/0000-00"
                      className="w-full px-5 py-4 bg-slate-50 dark:bg-zinc-800/50 border border-slate-200 dark:border-zinc-800 rounded-2xl text-sm font-bold outline-none focus:ring-2 focus:ring-emerald-500 transition-all"
                      required
                      autoFocus
                    />
                    <p className="mt-3 text-[10px] text-slate-400 font-medium leading-relaxed">
                      Insira apenas o CNPJ. Buscaremos automaticamente todos os dados (Razão Social, Endereço, Localização) para você.
                    </p>
                  </div>
                  <button 
                    type="submit"
                    disabled={isSearchingCnpj || !newCnpj}
                    className="w-full py-4 bg-emerald-600 text-white rounded-2xl text-xs font-black uppercase tracking-widest shadow-lg shadow-emerald-500/20 hover:bg-emerald-700 disabled:opacity-50 disabled:scale-100 active:scale-95 transition-all flex items-center justify-center gap-3"
                  >
                    {isSearchingCnpj ? <Loader2 className="w-5 h-5 animate-spin" /> : <Building2 className="w-5 h-5" />}
                    {isSearchingCnpj ? "Buscando..." : "Adicionar Cliente"}
                  </button>
                </form>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <NetworkAssignModal
        isOpen={isNetworkModalOpen}
        count={selectedIds.size}
        networks={existingNetworks(clients)}
        saving={savingNetwork}
        onClose={() => setIsNetworkModalOpen(false)}
        onConfirm={async (name) => {
          if (await assignNetwork(Array.from(selectedIds), name)) {
            setIsNetworkModalOpen(false);
            exitSelection();
          }
        }}
      />

      <ClientImportModal
        isOpen={isImportModalOpen}
        onClose={() => setIsImportModalOpen(false)}
        onImportComplete={() => {
          setIsImportModalOpen(false);
          queryClient.invalidateQueries({ queryKey: ['clients'] });
        }}
      />

      {tourTarget && <TourArrow targetId={tourTarget} label="Clique aqui" />}
    </div>
  );
}
