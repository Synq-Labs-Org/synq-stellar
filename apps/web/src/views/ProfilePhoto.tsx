/** The member's own photo: pick, crop to a square, see it, save or remove. */
import { useEffect, useRef, useState } from "react";
import type { Profile } from "@sync-stellar/schemas";
import { api } from "../lib/api.ts";
import { useAction } from "../lib/hooks.ts";
import { drawSquare, encodeSquare, PictureRefused, readPicture, type Crop } from "../lib/photo.ts";
import { Failure, Notice, Section } from "../ui/components.tsx";
import { Confirm } from "../ui/Confirm.tsx";
import { Face, Names } from "../ui/Person.tsx";
import "../styles/people.css";

const CENTRE: Crop = { zoom: 1, x: 0.5, y: 0.5 };
const SLIDERS = [["zoom", "Zoom", 1, 4], ["x", "Left to right", 0, 1], ["y", "Top to bottom", 0, 1]] as const;

export function ProfilePhoto({ profile, onSaved }: { profile: Profile; onSaved: (profile: Profile) => void }) {
  const [picture, setPicture] = useState<ImageBitmap | null>(null);
  const [crop, setCrop] = useState<Crop>(CENTRE);
  const [refused, setRefused] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  const save = useAction();
  const remove = useAction();
  const canvas = useRef<HTMLCanvasElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const picked = useRef(0);
  useEffect(() => {
    if (!picture || !canvas.current) return;
    drawSquare(canvas.current, picture, crop);
    canvas.current.focus();
  }, [picture]);
  useEffect(() => { if (picture && canvas.current) drawSquare(canvas.current, picture, crop); }, [crop]);

  const pick = async (chosen: File | undefined): Promise<void> => {
    if (!chosen) return;
    const mine = ++picked.current;
    setRefused(null);
    setSaid("");
    save.clear();
    try {
      const read = await readPicture(chosen);
      if (mine !== picked.current) return;
      setCrop(CENTRE);
      setPicture(read);
    } catch (failure) {
      setPicture(null);
      setRefused(failure instanceof PictureRefused ? failure.message : "That file could not be read.");
    }
  };
  const done = (next: Profile, text: string): void => {
    setPicture(null);
    setSaid(text);
    onSaved(next);
    file.current?.focus();
  };
  const upload = (): void => {
    let image: string;
    try {
      image = encodeSquare(picture!, crop);
    } catch (failure) {
      setRefused(failure instanceof PictureRefused ? failure.message : "The picture could not be prepared in this browser.");
      return;
    }
    void save.run(image, async (key) => done(await api("setPhoto", { body: { image }, key }), "Your photo is saved."));
  };

  return (
    <Section title="Your profile">
      <div className="person">
        <Face person={profile} size={72} />
        <div className="person-text"><Names person={profile} /></div>
      </div>
      <p className="muted">Signed-in members can see your photo. It is cut to a small square in this browser, which drops location data.</p>
      <div className="field">
        <label htmlFor="photo-file">{profile.photo === null ? "Add a photo" : "Change the photo"}</label>
        <input id="photo-file" ref={file} type="file" accept="image/jpeg,image/png,image/webp,image/*"
          onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ""; }} />
      </div>
      {refused && <Notice tone="error">{refused}</Notice>}
      {picture && (
        <div className="crop">
          <canvas ref={canvas} width={256} height={256} tabIndex={-1} role="img" aria-label="Preview of your new photo" />
          {SLIDERS.map(([key, label, min, max]) => (
            <label key={key} className="slider">{label}
              <input type="range" min={min} max={max} step={0.01} value={crop[key]} onChange={(e) => setCrop((c) => ({ ...c, [key]: Number(e.target.value) }))} />
            </label>
          ))}
          <div className="person-actions">
            <button type="button" className="primary" disabled={save.busy} onClick={upload}>Save photo</button>
            <button type="button" disabled={save.busy} onClick={() => { setPicture(null); file.current?.focus(); }}>Cancel</button>
          </div>
        </div>
      )}
      {profile.photo !== null && !picture && (
        <span className="danger"><Confirm label="Remove photo" name="Remove photo" question="Remove your photo? Your coloured initial is shown instead." yes="Remove it" disabled={remove.busy}
          onYes={() => void remove.run("remove", async (key) => done(await api("removePhoto", { body: {}, key }), "Your photo is removed."))} /></span>
      )}
      <p role="status">{said}</p>
      <Failure error={save.error} what="Saving the photo" />
      <Failure error={remove.error} what="Removing the photo" />
    </Section>
  );
}
