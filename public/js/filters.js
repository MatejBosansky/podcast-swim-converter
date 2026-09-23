// Port of podcast_swim_adapter's core/audio.py build_filters(). Keep this in
// sync with that file if the DSP chain ever changes there.

export const PRESETS = ["none", "mild", "strong"];

// "none" is for using this purely as a downloader (fetch + re-container to
// the chosen output format, no swim-clarity boost/EQ/compressor). Channels
// and playback speed are independent knobs from the clarity chain, so both
// still apply under "none" - only the swim-specific processing is skipped.
export function buildFilters(preset, mono, slow) {
  if (!PRESETS.includes(preset)) {
    throw new Error(`Unknown preset: ${preset}`);
  }

  let tempo = null;
  if (slow) {
    if (slow < 0.5 || slow > 2.0) {
      throw new Error("slow must be between 0.5 and 2.0");
    }
    tempo = `atempo=${slow}`;
  }

  if (preset === "none") {
    const chain = [];
    if (mono) chain.push("pan=mono|c0=0.5*c0+0.5*c1");
    if (tempo) chain.push(tempo);
    return chain.filter(Boolean).join(",");
  }

  let eq, comp, exciter, loud;

  if (preset === "mild") {
    eq = [
      "highpass=f=100",
      "equalizer=f=350:width_type=o:width=1.5:g=-3",
      "equalizer=f=1800:width_type=o:width=1:g=2",
      "equalizer=f=3200:width_type=o:width=1:g=4",
      "equalizer=f=5500:width_type=o:width=1:g=2",
    ];
    comp = "acompressor=threshold=-20dB:ratio=3:attack=8:release=60:makeup=1:knee=6";
    exciter = null;
    loud = "loudnorm=I=-15:TP=-1.5:LRA=7";
  } else {
    eq = [
      "highpass=f=120",
      "equalizer=f=350:width_type=o:width=1.5:g=-5",
      "equalizer=f=1800:width_type=o:width=1:g=3",
      "equalizer=f=3200:width_type=o:width=1:g=7",
      "equalizer=f=5500:width_type=o:width=1:g=5",
    ];
    comp = "acompressor=threshold=-24dB:ratio=4.5:attack=6:release=50:makeup=1:knee=6";
    // Adds lower harmonics of high-frequency content so consonant detail
    // survives even where the bone-conduction driver rolls off entirely.
    exciter = "aexciter=amount=2:drive=8.5:blend=1:freq=6500:ceil=13000";
    loud = "loudnorm=I=-13:TP=-1:LRA=5";
  }

  const chain = [];
  if (mono) chain.push("pan=mono|c0=0.5*c0+0.5*c1");
  chain.push(...eq);
  chain.push(comp);
  if (exciter) chain.push(exciter);
  chain.push(loud);
  // loudnorm upsamples to 192 kHz internally and nothing brings it back
  // down: wav/flac/ogg came out at 192 kHz and m4a/mp4 at 96 kHz - ~4x the
  // file size (enough to blow the browser's memory on a long wav) and a rate
  // many hardware players can't play at all. aformat rather than aresample:
  // an explicit aresample here leaves ffmpeg unable to pick a channel layout
  // for encoders that accept any (wav/flac/aac), failing the conversion.
  chain.push("aformat=sample_rates=44100");
  if (tempo) chain.push(tempo);

  return chain.filter(Boolean).join(",");
}

export const OUTPUT_FORMATS = {
  mp3: { ext: "mp3", mime: "audio/mpeg", args: ["-c:a", "libmp3lame", "-q:a", "2"] },
  m4a: { ext: "m4a", mime: "audio/mp4", args: ["-c:a", "aac", "-b:a", "192k"] },
  // Same AAC-in-MP4 container as m4a - some devices/players only recognize
  // the .mp4 extension for audio, not .m4a, despite it being the same format.
  // Deliberately mime "video/mp4" (not "audio/mp4", which m4a uses): most
  // browsers/OSes map "audio/mp4" to the .m4a extension internally and will
  // silently rename a downloaded .mp4 back to .m4a to match, defeating the
  // whole point of this option. "video/mp4" is unambiguously tied to .mp4
  // everywhere, even though this file has no video track.
  mp4: { ext: "mp4", mime: "video/mp4", args: ["-c:a", "aac", "-b:a", "192k"] },
  // ffmpeg's own opus encoder, not libopus: libopus is broken in this
  // ffmpeg.wasm build - on both the single- and multi-threaded cores it
  // usually crashes ("memory access out of bounds") or hangs, especially on
  // stereo input. The native one is flagged experimental, hence -strict -2,
  // and only takes 48 kHz.
  opus: { ext: "opus", mime: "audio/ogg", args: ["-c:a", "opus", "-strict", "-2", "-ar", "48000", "-b:a", "128k"] },
  ogg: { ext: "ogg", mime: "audio/ogg", args: ["-c:a", "libvorbis", "-q:a", "5"] },
  wav: { ext: "wav", mime: "audio/wav", args: ["-c:a", "pcm_s16le"] },
  flac: { ext: "flac", mime: "audio/flac", args: ["-c:a", "flac"] },
};
