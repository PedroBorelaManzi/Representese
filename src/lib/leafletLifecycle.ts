// src/lib/leafletLifecycle.ts
//
// Encerramento seguro dos mapas Leaflet.
//
// `map.remove()` (que o react-leaflet chama ao desmontar o <MapContainer>)
// apaga o painel do mapa, mas o Leaflet 1.9.4 deixa temporizadores dele vivos:
// o de 250ms que finaliza a animação de zoom e o de 40ms da roda do mouse.
// Quando disparam depois, estouram "Cannot read properties of undefined
// (reading '_leaflet_pos')". O mesmo vale pros nossos invalidateSize() com
// atraso.
//
// Tudo aqui se pendura no evento `unload`, que o próprio `map.remove()`
// dispara. Limpeza de efeito não serviria sozinha: ao desmontar, o React roda
// a limpeza do <MapContainer> (o remove()) ANTES da dos filhos dele, e o mapa
// também é recriado sem a página desmontar (tela cheia troca a `key`).
import { useEffect } from "react";
import { useMap } from "react-leaflet";
import L from "leaflet";

/** Partes internas do Leaflet 1.9.4 sem equivalente público. `map.stop()` não
 *  resolve: durante a animação de zoom ele retorna sem cancelar nada. */
type MapaInterno = L.Map & {
  _animatingZoom?: boolean;
  scrollWheelZoom?: L.Handler & { _timer?: ReturnType<typeof setTimeout> };
  touchZoom?: L.Handler & { _animRequest?: number };
};

/** `invalidateSize()` com atraso, cancelado se o mapa for destruído antes. */
export function ajustarTamanhoDepois(map: L.Map, ms: number): void {
  const cancelar = () => clearTimeout(timer);
  const timer = setTimeout(() => {
    map.off("unload", cancelar);
    map.invalidateSize();
  }, ms);
  map.once("unload", cancelar);
}

function cancelarPendencias(this: L.Map): void {
  const map = this as MapaInterno;
  // Com a marca desligada, o temporizador de fim de zoom não faz nada.
  map._animatingZoom = false;
  clearTimeout(map.scrollWheelZoom?._timer);
  // Quadro de pinça agendado e ainda não desenhado.
  if (map.touchZoom?._animRequest) L.Util.cancelAnimFrame(map.touchZoom._animRequest);
}

/** Colocar dentro de todo <MapContainer>. Não desenha nada. */
export function EncerrarMapaComSeguranca() {
  const map = useMap();
  useEffect(() => {
    // Sem limpeza de propósito: o ouvinte vive e morre com o mapa. Registrar
    // de novo a mesma função é ignorado pelo Leaflet.
    map.on("unload", cancelarPendencias);
  }, [map]);
  return null;
}
