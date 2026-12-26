// MPL-2.0. Copies an already rasterized drawing and reads it back away from the main thread.
self.onmessage = event => {
    const {id, bitmap, width, height, nearest} = event.data;
    try {
        const canvas = new OffscreenCanvas(width, height);
        const context = canvas.getContext('2d');
        context.imageSmoothingEnabled = !nearest;
        context.clearRect(0, 0, width, height);
        context.drawImage(bitmap, 0, 0, width, height);
        bitmap.close();
        const pixels = context.getImageData(0, 0, width, height);
        self.postMessage({id, ok: true, pixels: pixels.data.buffer}, [pixels.data.buffer]);
    } catch (error) {
        self.postMessage({id, ok: false, error: String(error && error.message || error)});
    }
};
