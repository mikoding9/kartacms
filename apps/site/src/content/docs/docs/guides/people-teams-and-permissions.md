---
title: People, teams and permissions
description: "Invite people, give them a role, and decide which layers and which rows each team can see."
---

Decide who can do what. A **role** says what someone may do. **Teams** say with which layers and maps. Only admins manage people and teams, under **People**.

## Roles

| Role | Can do |
|---|---|
| **Viewer** | Read and export what their teams allow, and make maps of their own |
| **Editor** | The same, and edit features where a team allows it |
| **Publisher** | The same, and upload data and manage layers for their teams |
| **Admin** | Everything. Admins need no team |

Each person has one role. Both parts are needed: an Editor in no team edits nothing, and a Viewer in a team that can edit still only reads.

## Add someone

1. Go to **People** and choose **Add user**.
2. Enter their name and email, and choose a role and teams. Someone without a team sees public layers only.
3. Send them the invite link that Karta shows. If the server has [email](/docs/operate/email/), Karta sends it too.

They choose their own password. People can also sign in with [an account they already have](/docs/operate/single-sign-on/).

## Teams

Make a team for each group that works with the same data. A person can be in up to 20 teams and gets what **any** of them allows. Joining a team never takes something away.

**Can make public** is off for a new team. Turn it on if its publishers may open the team's layers and their own maps to everyone.

## Give a team access to a layer

Open the layer's **Permissions** tab. For each team choose no access, the whole layer, or some rows. Then tick what else it may do:

| Permission | What it adds |
|---|---|
| **Can export** | Download the data as a file |
| **Can edit** | Change features, for its Editors and Publishers |
| **Can manage** | Styles, fields, new data, mode and deleting, for its Publishers. Needs the whole layer |

A layer that a publisher uploads belongs to their team, which gets all of these at once.

![The Permissions tab. One team reads the whole layer, one has no access, and one reads only the rows where continent is Africa.](../../../../assets/screens/screen-permissions.webp)

## Show a team only some rows

A **row rule** lets a team see only the rows that match, for example `district is North`. You build it in a form, with conditions on the fields or an area on the map. The rule also counts for exports, editing and the API.

- **View as a team** shows the layer as that team sees it.
- Row rules work on **live** layers only. See [what happens when you switch](/docs/guides/choose-how-a-layer-is-served/#row-rules).
- If someone is in two teams with a rule each, they see the rows of both. If one team has the whole layer, they see all of it.
- The same rule counts for the whole team. A rule cannot refer to the person who is looking.

:::caution
A public map shows its layers whole to everyone. A row rule does not protect a layer that is on a public map.
:::

When you save a row rule on a layer that public maps show, Karta names those maps first. You then choose:

- **Make private and save.** The maps become private together with the rule. They no longer open for visitors, and they leave the catalogue. An admin can make them public again.
- **Save and leave public.** The rule is saved. Everyone still sees all rows on those maps, people in the team too.
- **Cancel.** Nothing changes.

Karta never makes a map private by itself. A public layer cannot have a row rule at all.

**Layers made from this one** keep every row as well: they are copies with permissions of their own. Karta names them before you save the rule. See [Make a layer from other layers](/docs/guides/make-a-layer-from-other-layers/#who-can-see-it).

A script saves a rule with `PUT /api/layers/{id}/permissions/{teamId}`. `GET /api/layers/{id}/maps` lists the maps beforehand: those with `opensLayer` show every row. Send `"publicMaps": "makePrivate"` with the rule to make them private in the same step. Without it they stay public, and the answer names them in `publicMaps`.

## When someone leaves

The menu at the end of each person's row has both:

- **Disable** ends their access and keeps everything. Their sessions and API keys stop.
- **Delete** removes the account. You can also delete the layers and files of their personal team, and their maps. Karta first lists what goes and what stays.

[Webhooks](/docs/guides/webhooks/) that an admin set up keep sending, also when you only take the admin role away. Karta lists them and offers to turn them off in the same step.

If people sign in through a provider, disable them in Karta too. Removing them only there leaves their API keys working.

## When a change takes effect

A new role or team counts at once in the panel. Map tiles that someone has open can follow up to 5 minutes later.

## See what happened

The **Audit log** shows who changed what, and when. Filter it by person, by kind of change or by days. It is for admins.
