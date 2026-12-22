import { ENGINE_INFO as anim } from "@facet/anim";
import { ENGINE_INFO as core } from "@facet/core";
import { ENGINE_INFO as decimate } from "@facet/decimate";
import { ENGINE_INFO as deform } from "@facet/deform";
import { ENGINE_INFO as io } from "@facet/io";
import { ENGINE_INFO as mask } from "@facet/mask";
import { ENGINE_INFO as protocol } from "@facet/protocol";
import { ENGINE_INFO as repair } from "@facet/repair";
import { ENGINE_INFO as sculpt } from "@facet/sculpt";
import { ENGINE_INFO as texture } from "@facet/texture";
import { ENGINE_INFO as engine } from "./engine-info";

/** Name and version of every Facet engine package this build contains, sorted by name. */
export const ENGINES: readonly Readonly<{ name: string; version: string }>[] = Object.freeze(
  [anim, core, decimate, deform, engine, io, mask, protocol, repair, sculpt, texture].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
);
