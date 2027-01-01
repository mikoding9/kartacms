import { defineCollection, reference } from "astro:content";
import { docsLoader } from "@astrojs/starlight/loaders";
import { docsSchema } from "@astrojs/starlight/schema";
import { glob } from "astro/loaders";
import { z } from "astro/zod";

export const collections = {
  docs: defineCollection({ loader: docsLoader(), schema: docsSchema() }),
  /** The posts under /blog/. The file's name is the end of the address. */
  blog: defineCollection({
    loader: glob({ base: "./src/content/blog", pattern: "*.md" }),
    schema: ({ image }) =>
      z.object({
        title: z.string(),
        description: z.string(),
        /** How the map of the post is made. */
        label: z.enum(["By hand", "With the API"]),
        date: z.coerce.date(),
        /** The version of Karta that the steps were followed on. */
        version: z.string(),
        cover: image(),
        coverAlt: z.string(),
        /** The finished map, on the demo. */
        map: z.url(),
        /** The post that makes the same map the other way. */
        other: reference("blog").optional(),
      }),
  }),
};
