import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { AGENT_ID } from "./catalog";

/** An image making a VM would download, as the confirmation names it. */
export const imageDownloadSchema = z.object({
  /** The image as pinned: repository, tag and digest. */
  ref: z.string(),
  /** What it is, with its version. */
  what: z.string(),
  /** Where it comes from: "Docker Hub", or the registry's host. */
  source: z.string(),
  /** Why it is listed though it may already be there; null for an image not on this machine. */
  note: z.string().nullable(),
});

export type ImageDownload = z.infer<typeof imageDownloadSchema>;

/**
 * The images a new or recreated VM with these agents would download: the `shell` workload and agent
 * kits not in the sandbox hosts' image store, and the kubectl kit with Kubernetes. `hosts.create` and
 * `hosts.recreate` refuse to go on unless each of them is in their `confirmedDownloads`.
 */
export const hostDownloadsRpc = defineRpc({
  name: "hosts.downloads",
  input: z.object({
    agents: z.array(z.string().regex(AGENT_ID)).min(1),
    kubernetes: z.boolean(),
  }),
  output: z.object({
    downloads: z.array(imageDownloadSchema),
    /** Why the image store could not be read: then every image is listed. */
    cacheError: z.string().nullable(),
  }),
});

/** The references a user agreed to download, as `hosts.create` and `hosts.recreate` take them. */
export const confirmedDownloadsSchema = z.array(z.string().min(1)).max(32).optional();
