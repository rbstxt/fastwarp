// Ported from TurboWarp scratch-gui src/lib/cloud-provider.js (GPL-3.0).

const anonymizeUsername = username => {
    if (/^player\d{2,7}$/i.test(username)) {
        return 'player';
    }
    return username;
};

function createThrottle(fn, waitMs) {
    let lastCall = 0;
    let timer = null;
    let pendingArgs = null;
    let pendingThis = null;
    return function throttled(...args) {
        const now = performance.now();
        const remaining = waitMs - (now - lastCall);
        if (remaining <= 0) {
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            lastCall = now;
            fn.apply(this, args);
        } else {
            pendingArgs = args;
            pendingThis = this;
            if (timer === null) {
                timer = setTimeout(() => {
                    timer = null;
                    lastCall = performance.now();
                    const a = pendingArgs;
                    const t = pendingThis;
                    pendingArgs = null;
                    pendingThis = null;
                    if (a) fn.apply(t, a);
                }, remaining);
            }
        }
    };
}

export class CloudProvider {
    constructor(cloudHost, vm, username, projectId) {
        this.vm = vm;
        this.username = anonymizeUsername(String(username ?? ''));
        this.projectId = String(projectId ?? '');
        this.cloudHost = cloudHost;
        this.connectionAttempts = 0;
        this.queuedData = [];
        this.connection = null;
        this._connectionTimeout = null;
        this.sendCloudData = createThrottle(this._sendCloudData, 50);
        this.openConnection();
    }

    openConnection() {
        this.connectionAttempts += 1;
        try {
            if (!this.cloudHost || (!this.cloudHost.includes('ws://') && !this.cloudHost.includes('wss://'))) {
                this.cloudHost = (location.protocol === 'http:' ? 'ws://' : 'wss://') + this.cloudHost;
            }
            this.connection = new WebSocket(this.cloudHost);
        } catch (e) {
            console.warn('[FastWarp] WebSocket unavailable for cloud variables', e);
            this.connection = null;
            return;
        }
        this.connection.onerror = this.onError.bind(this);
        this.connection.onmessage = this.onMessage.bind(this);
        this.connection.onopen = this.onOpen.bind(this);
        this.connection.onclose = this.onClose.bind(this);
    }

    onError() {
        // Error is followed by close, which handles reconnect.
    }

    onMessage(event) {
        const messageString = String(event.data ?? '');
        for (const message of messageString.split('\n')) {
            if (!message) continue;
            try {
                const parsed = this.parseMessage(JSON.parse(message));
                if (this.vm) this.vm.postIOData('cloud', parsed);
            } catch {
                // ignore malformed server frame
            }
        }
    }

    onOpen() {
        this.connectionAttempts = 1;
        this.writeToServer('handshake');
        for (const data of this.queuedData) {
            this.sendCloudData(data);
        }
        this.queuedData = [];
    }

    onClose(e) {
        if (e && e.code === 4002) {
            this.onInvalidUsername();
            return;
        }
        if (e && (e.code === 4003 || e.code === 4004)) {
            return;
        }
        const randomizedTimeout = Math.random() * this.exponentialTimeout();
        this._connectionTimeout = window.setTimeout(this.openConnection.bind(this), randomizedTimeout);
    }

    onInvalidUsername() { /* overridden by caller */ }

    exponentialTimeout() {
        return (Math.pow(2, Math.min(this.connectionAttempts, 5)) - 1) * 1000;
    }

    parseMessage(message) {
        const varData = {};
        if (message && message.method === 'set') {
            varData.varUpdate = {
                name: message.name,
                value: message.value,
            };
        }
        return varData;
    }

    writeToServer(methodName, dataName, dataValue, dataNewName) {
        const msg = {
            method: methodName,
            user: this.username,
            project_id: this.projectId,
        };
        if (dataName) msg.name = dataName;
        if (dataNewName) msg.new_name = dataNewName;
        if (typeof dataValue !== 'undefined' && dataValue !== null) msg.value = dataValue;

        const dataToWrite = JSON.stringify(msg);
        if (this.connection && this.connection.readyState === WebSocket.OPEN) {
            this.sendCloudData(dataToWrite);
        } else if (msg.method === 'create' || msg.method === 'delete' || msg.method === 'rename') {
            this.queuedData.push(dataToWrite);
        }
    }

    _sendCloudData(data) {
        if (this.connection && this.connection.readyState === WebSocket.OPEN) {
            this.connection.send(`${data}\n`);
        }
    }

    createVariable(name, value) {
        this.writeToServer('create', name, value);
    }

    updateVariable(name, value) {
        this.writeToServer('set', name, value);
    }

    renameVariable(oldName, newName) {
        this.writeToServer('rename', oldName, null, newName);
    }

    deleteVariable(name) {
        this.writeToServer('delete', name);
    }

    requestCloseConnection() {
        if (this.connection &&
            this.connection.readyState !== WebSocket.CLOSING &&
            this.connection.readyState !== WebSocket.CLOSED) {
            this.connection.onclose = () => {};
            this.connection.onerror = () => {};
            this.connection.close();
        }
        this.clear();
    }

    clear() {
        this.connection = null;
        this.vm = null;
        this.username = null;
        this.projectId = null;
        if (this._connectionTimeout !== null) {
            clearTimeout(this._connectionTimeout);
            this._connectionTimeout = null;
        }
        this.connectionAttempts = 0;
    }
}

export default CloudProvider;
