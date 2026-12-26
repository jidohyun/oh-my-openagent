import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { statSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { asHomeOwner } from "./as-home-owner"

const undo: (() => unknown)[] = []
afterEach(async () => {
  for (const step of undo.splice(0).reverse()) await step()
})

/** A superuser made of stand-ins: every change of rights is recorded and kept. */
async function superuser(options: { readonly failRestore?: boolean } = {}) {
  const home = await mkdtemp(join(tmpdir(), "omo-home-owner-"))
  undo.push(() => rm(home, { recursive: true, force: true }))
  const steps: string[] = []
  const now = { euid: 0, egid: 0 }
  const stand = <K extends "getuid" | "getgroups" | "setgroups" | "getegid" | "setegid" | "geteuid" | "seteuid">(
    name: K,
    replacement: (value: never) => unknown,
  ) => {
    const spy = spyOn(process, name).mockImplementation(replacement as never)
    undo.push(() => spy.mockRestore())
  }
  stand("getuid", () => 0)
  stand("getgroups", () => [0, 7])
  stand("getegid", () => now.egid)
  stand("geteuid", () => now.euid)
  stand("setgroups", (groups: readonly number[]) => void steps.push(`groups ${groups}`))
  stand("setegid", (gid: number) => void (steps.push(`gid ${gid}`), (now.egid = gid)))
  stand("seteuid", (uid: number) => {
    steps.push(`uid ${uid}`)
    if (uid === 0 && options.failRestore) throw new Error("EPERM")
    now.euid = uid
  })
  const { uid, gid } = statSync(home)
  return { codexHome: join(home, ".codex"), steps, taken: [`groups ${gid}`, `gid ${gid}`, `uid ${uid}`] }
}
const GIVEN_BACK = ["uid 0", "gid 0", "groups 0,7"]

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("asHomeOwner", () => {
  test("#given the superuser #when work runs on a person's home #then it has the owner's rights, which are given back in reverse", async () => {
    const { codexHome, steps, taken } = await superuser()

    const result = asHomeOwner(codexHome, () => {
      steps.push("work")
      return "done"
    })

    expect(result).toBe("done")
    expect(steps).toEqual([...taken, "work", ...GIVEN_BACK])
  })

  test("#given work that fails #when it ends #then the rights are given back all the same", async () => {
    const { codexHome, steps } = await superuser()
    const work = () => {
      throw new Error("disk full")
    }

    expect(() => asHomeOwner(codexHome, work)).toThrow("disk full")

    expect(steps.slice(3)).toEqual(GIVEN_BACK)
  })

  test("#given rights that cannot be given back #when the work ends #then the process ends", async () => {
    const { codexHome } = await superuser({ failRestore: true })
    const said = spyOn(process.stderr, "write").mockImplementation(() => true)
    const exit = spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`)
    })
    undo.push(
      () => said.mockRestore(),
      () => exit.mockRestore(),
    )

    expect(() => asHomeOwner(codexHome, () => "done")).toThrow("exit 1")
  })

  test("#given work the owner may not do #when it is refused #then the message names the folder and the way out", async () => {
    const { codexHome } = await superuser()
    const refused = () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" })
    }

    expect(() => asHomeOwner(codexHome, refused)).toThrow(/sudo chown -R \d+ .*\.codex.*without sudo/)
  })

  test("#given asynchronous work #when it is passed #then it is not accepted", async () => {
    const { codexHome } = await superuser()

    expect(() => asHomeOwner(codexHome, async () => "later")).toThrow("synchronous")
  })

  test("#given a runtime without these calls #when the superuser runs it #then it refuses instead of going on", async () => {
    const { codexHome, steps } = await superuser()
    const seteuid = process.seteuid
    Reflect.set(process, "seteuid", undefined)
    undo.push(() => Reflect.set(process, "seteuid", seteuid))

    expect(() => asHomeOwner(codexHome, () => steps.push("work"))).toThrow("without sudo")

    expect(steps).toEqual([])
  })

  test("#given another user, or the superuser's own home #when work runs #then no rights change", async () => {
    const { steps } = await superuser()
    asHomeOwner("/.codex", () => steps.push("own home"))
    for (const step of undo.splice(0).reverse()) await step()
    asHomeOwner(join(tmpdir(), ".codex"), () => steps.push("plain user"))

    expect(steps).toEqual(["own home", "plain user"])
  })
})
