import { describe, it, expect, vi } from "vitest";
import { fetchAllRows, fetchAllRowsIn } from "./fetchAllRows";

/** Imita a API: respeita o range pedido e nunca passa de 1000 linhas. */
const tabela = (total: number) => {
  const linhas = Array.from({ length: total }, (_, i) => ({ id: `r${i}` }));
  return vi.fn((from: number, to: number) =>
    Promise.resolve({ data: linhas.slice(from, Math.min(to + 1, from + 1000)), error: null as any })
  );
};

describe("fetchAllRows", () => {
  it.each([
    [0, 1],
    [999, 1],
    [1000, 2],
    [1001, 2],
    [2500, 3],
  ])("%i linhas: traz todas, na ordem, em %i consulta(s)", async (total, consultas) => {
    const build = tabela(total);
    const { data, error } = await fetchAllRows(build);
    expect(error).toBeNull();
    expect(data!.map((r) => r.id)).toEqual(Array.from({ length: total }, (_, i) => `r${i}`));
    expect(build).toHaveBeenCalledTimes(consultas);
  });

  it("erro na 2ª página: devolve só o erro, nunca o parcial", async () => {
    const ok = tabela(2500);
    const falha = new Error("caiu");
    const r = await fetchAllRows<{ id: string }>((from, to) =>
      from === 1000 ? Promise.resolve({ data: null, error: falha }) : ok(from, to)
    );
    expect(r).toEqual({ data: null, error: falha });
  });

  it("exceção na consulta também vira erro", async () => {
    const r = await fetchAllRows(() => Promise.reject(new Error("rede")));
    expect(r.data).toBeNull();
    expect(r.error.message).toBe("rede");
  });

  it("página que não responde estoura o timeout", async () => {
    const r = await fetchAllRows(() => new Promise<any>(() => {}), { timeoutMs: 10 });
    expect(r.data).toBeNull();
    expect(r.error.message).toContain("timeout");
  });

  it("não repete a linha empurrada de uma página para a outra", async () => {
    const p1 = Array.from({ length: 1000 }, (_, i) => ({ id: `r${i}` }));
    const p2 = [{ id: "r999" }, { id: "r1000" }];
    const { data } = await fetchAllRows((from) => Promise.resolve({ data: from ? p2 : p1, error: null }));
    expect(data).toHaveLength(1001);
  });

  it("mantém linhas iguais quando a consulta não traz id", async () => {
    const { data } = await fetchAllRows(() =>
      Promise.resolve({ data: [{ category: "A" }, { category: "A" }], error: null })
    );
    expect(data).toHaveLength(2);
  });

  it("maxRows para no teto pedido", async () => {
    const build = tabela(5000);
    const { data } = await fetchAllRows(build, { maxRows: 1500 });
    expect(data).toHaveLength(1500);
    expect(build).toHaveBeenLastCalledWith(1000, 1499);
  });
});

describe("fetchAllRowsIn", () => {
  it("quebra a lista em blocos de 100, sem repetidos, e pagina cada bloco", async () => {
    const ids = Array.from({ length: 650 }, (_, i) => i);
    const blocos: number[][] = [];
    // 11 linhas por id: cada bloco cheio devolve 1100, ou seja, 2 páginas.
    const { data, error } = await fetchAllRowsIn([...ids, 0, 1], (bloco, from, to) => {
      if (from === 0) blocos.push(bloco);
      const linhas = bloco.flatMap((v) => Array.from({ length: 11 }, () => ({ v })));
      return Promise.resolve({ data: linhas.slice(from, to + 1), error: null });
    });
    expect(error).toBeNull();
    expect(data).toHaveLength(650 * 11);
    expect(blocos.map((b) => b.length)).toEqual([100, 100, 100, 100, 100, 100, 50]);
  });

  it("lista vazia não consulta nada", async () => {
    const build = vi.fn();
    expect(await fetchAllRowsIn([], build)).toEqual({ data: [], error: null });
    expect(build).not.toHaveBeenCalled();
  });

  it("um bloco com erro derruba a leitura inteira", async () => {
    const falha = new Error("x");
    const r = await fetchAllRowsIn(Array.from({ length: 250 }, (_, i) => i), (b) =>
      Promise.resolve(b[0] === 100 ? { data: null, error: falha } : { data: [{ ok: 1 }], error: null })
    );
    expect(r).toEqual({ data: null, error: falha });
  });
});
