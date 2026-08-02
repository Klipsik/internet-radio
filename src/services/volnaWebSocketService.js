/**
 * WebSocket клиент volna.top (wss://wss.volna.top)
 */

const WS_URL = 'wss://wss.volna.top';
const PLAY_TIMEOUT_MS = 8000;
const MAX_FAST_RECONNECT = 5;

class VolnaWebSocketService {
  constructor() {
    this.ws = null;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.currentStationId = null;
    this.wasPlaying = false;
    this.pendingPlay = null;
    this.handlers = {
      stationData: new Set(),
      trackUpdate: new Set(),
      listeners: new Set(),
      open: new Set(),
      close: new Set()
    };
  }

  on(event, handler) {
    if (this.handlers[event]) {
      this.handlers[event].add(handler);
    }
    return () => this.off(event, handler);
  }

  off(event, handler) {
    this.handlers[event]?.delete(handler);
  }

  _emit(event, payload) {
    this.handlers[event]?.forEach((handler) => {
      try {
        handler(payload);
      } catch {
        // ignore handler errors
      }
    });
  }

  isConnected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  connect({ stationId = 0, wasPlaying = false } = {}) {
    this.currentStationId = stationId || 0;
    this.wasPlaying = wasPlaying;

    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this._openSocket();
  }

  disconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempts = 0;
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
    this._rejectPendingPlay(new Error('WebSocket disconnected'));
  }

  _openSocket() {
    try {
      this.ws = new WebSocket(WS_URL);
    } catch (error) {
      this._scheduleReconnect();
      return;
    }

    this.ws.onopen = () => {
      this.reconnectAttempts = 0;
      const type = this.wasPlaying ? 'reconnect_wss' : 'open_page';
      this.ws.send(JSON.stringify({
        type,
        user_id: null,
        station: this.currentStationId || 0
      }));
      this._emit('open', { stationId: this.currentStationId });
    };

    this.ws.onmessage = (event) => {
      this._handleMessage(event.data);
    };

    this.ws.onclose = () => {
      this._emit('close', {});
      this._rejectPendingPlay(new Error('WebSocket closed'));
      this._scheduleReconnect();
    };

    this.ws.onerror = () => {
      try {
        this.ws?.close();
      } catch {
        // ignore
      }
    };
  }

  _scheduleReconnect() {
    if (this.reconnectTimer) return;

    this.reconnectAttempts += 1;
    let delay;
    if (this.reconnectAttempts <= MAX_FAST_RECONNECT) {
      delay = (Math.floor(Math.random() * 10) + 1) * 1000;
    } else {
      delay = Math.min(120000, 10000 * Math.min(this.reconnectAttempts - MAX_FAST_RECONNECT, 12));
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._openSocket();
    }, delay);
  }

  _rejectPendingPlay(error) {
    if (!this.pendingPlay) return;
    clearTimeout(this.pendingPlay.timeout);
    this.pendingPlay.reject(error);
    this.pendingPlay = null;
  }

  _handleMessage(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }

    const type = message.type;

    if (type === 'play_station') {
      if (this.pendingPlay && message.station === this.pendingPlay.stationId) {
        clearTimeout(this.pendingPlay.timeout);
        this.pendingPlay.resolve(message);
        this.pendingPlay = null;
      }
      this.currentStationId = message.station;
      this.wasPlaying = true;
      this._emit('stationData', message);
      return;
    }

    if (type === 'meta_update') {
      this._emit('trackUpdate', message);
      return;
    }

    if (type === 'listen_update') {
      this._emit('listeners', message);
      return;
    }

    if (type === 'reconnect_wss' || type === 'open_page') {
      if (message.data) {
        this._emit('stationData', message);
      }
    }
  }

  /**
   * Подписаться на станцию и дождаться play_station response
   * @param {string} stationId - meta_key (ruwave, hypefm, ...)
   */
  playStation(stationId) {
    if (!stationId) {
      return Promise.reject(new Error('Empty station id'));
    }

    this.currentStationId = stationId;
    this.wasPlaying = true;

    if (!this.isConnected()) {
      this.connect({ stationId, wasPlaying: true });
    }

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (this.pendingPlay?.stationId === stationId) {
          this.pendingPlay = null;
        }
        reject(new Error('Volna WS play_station timeout'));
      }, PLAY_TIMEOUT_MS);

      this.pendingPlay = { stationId, resolve, reject, timeout };

      const send = () => {
        if (!this.isConnected()) return false;
        this.ws.send(JSON.stringify({ type: 'play_station', station: stationId }));
        return true;
      };

      if (send()) return;

      const onOpen = () => {
        this.off('open', onOpen);
        if (this.pendingPlay?.stationId === stationId) {
          send();
        }
      };
      this.on('open', onOpen);
    });
  }
}

export const volnaWS = new VolnaWebSocketService();
export default volnaWS;
