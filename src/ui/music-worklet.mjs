/** Stereo interleaved PCM queue. Transfer ownership releases segments immediately after rendering. */
class MusicPcmProcessor extends AudioWorkletProcessor {
  /** @param {object} options Trusted module processorOptions supplied by the bounded player. */
  constructor(options) {
    super();
    this.maximum = options.processorOptions.maximumFrames; // Four seconds at context sample rate.
    this.channels = options.processorOptions.channels; // Fixed stereo output.
    this.queue = []; // Owned short transferable PCM blocks, released after rendering.
    this.frames = 0; // Frames currently queued; independently bounded before admission.
    this.offset = 0; // Interleaved-sample offset in the current head block.
    this.underflowSent = true; // At most one empty-queue notification between accepted blocks.
    this.peak = 0; // Maximum observed queued frames for finite-buffer verification.
    this.consumed = 0; // Actually rendered sample-frame count; never a declared byte total.
    this.port.onmessage = (event) => {
      // event contains one command and correlation ID.
      const { id, samples } = event.data; // id/samples identify this short transferable block; absent samples means stats.
      if (samples !== undefined) {
        if (
          !(samples instanceof Float32Array) ||
          samples.length % this.channels ||
          this.frames + samples.length / this.channels > this.maximum
        ) {
          this.port.postMessage({ id, error: "CAPACITY" });
          return;
        }
        this.underflowSent = false;
        this.queue.push(samples);
        this.frames += samples.length / this.channels;
        this.peak = Math.max(this.peak, this.frames);
      }
      this.port.postMessage({
        id,
        queuedFrames: this.frames,
        peakFrames: this.peak,
        consumedFrames: this.consumed,
      });
    };
  }
  /** @param {Array} inputs Unused input buses. @param {Array} outputs Native zero-initialized stereo output. */
  process(inputs, outputs) {
    void inputs;
    const output = outputs[0]; // Native render quantum; unused frames remain silence during buffering.
    for (let frame = 0; frame < output[0].length && this.queue.length; frame++) {
      // frame is the current output sample frame.
      const head = this.queue[0]; // Current short interleaved segment.
      for (let channel = 0; channel < this.channels; channel++)
        output[channel][frame] = head[this.offset + channel]; // channel selects left/right PCM.
      this.offset += this.channels;
      this.frames--;
      this.consumed++;
      if (this.offset === head.length) {
        this.queue.shift();
        this.offset = 0;
      }
    }
    if (!this.frames && !this.underflowSent) {
      this.underflowSent = true;
      this.port.postMessage({
        id: 0,
        queuedFrames: 0,
        peakFrames: this.peak,
        consumedFrames: this.consumed,
      });
    } // A stalled main thread cannot accumulate unbounded periodic status messages.
    return true;
  }
}
registerProcessor("music-pcm", MusicPcmProcessor);
