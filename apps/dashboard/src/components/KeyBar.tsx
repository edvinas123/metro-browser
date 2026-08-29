import { useState } from "react";
import { getKey, setKey, clearKey } from "../store";

export function KeyBar({ onChange }: { onChange: () => void }) {
  const [value, setValue] = useState(getKey());
  const save = () => { setKey(value.trim()); onChange(); };
  const clear = () => { clearKey(); setValue(""); onChange(); };
  return (
    <div className="keybar">
      <input type="password" placeholder="API key" value={value} onChange={(e) => setValue(e.target.value)} />
      <button className="primary" onClick={save}>Save</button>
      <button onClick={clear}>Clear</button>
    </div>
  );
}
