import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'

/** Operator-selected, version-pinned, public artifacts; never a control-plane home. */
export interface SharedRuntimeArtifacts {
  node?: string
  npm?: string
  dsh?: string
  packages?: string
}

export function sharedArtifactsFromEnv(env: NodeJS.ProcessEnv = process.env): SharedRuntimeArtifacts | undefined {
  const artifacts = {
    node: env.RCM_SHARED_NODE?.trim(),
    npm: env.RCM_SHARED_NPM_DIR?.trim(),
    dsh: env.RCM_SHARED_DSH_DIR?.trim(),
    packages: env.RCM_SHARED_PACKAGE_ARCHIVES?.trim(),
  }
  return Object.values(artifacts).some(Boolean) ? artifacts : undefined
}

function below(root: string, child: string): boolean {
  const relative = path.relative(root, child)
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
}

/** mountinfo includes bind mounts (which may share the parent filesystem device). */
export function hasNestedLinuxMount(root: string, mountInfo: string): boolean {
  return mountInfo.split('\n').some(line => {
    const encoded = line.split(' ')[4]
    if (!encoded) return false
    const mount = encoded.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)))
    return mount !== root && below(root, mount)
  })
}

export function resolveSharedArtifacts(
  artifacts: SharedRuntimeArtifacts,
  protectedPaths: readonly string[],
): SharedRuntimeArtifacts {
  let mountInfo: string | undefined
  const roots = protectedPaths.filter(Boolean).map(value => {
    try { return realpathSync(value) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return path.resolve(value)
    }
  })
  function pin(value: string | undefined, key: string, type: 'node' | 'dir'): string | undefined {
    if (!value) return undefined
    if (!path.isAbsolute(value) || path.normalize(value) !== value || /[\x00-\x1f\x7f]/u.test(value)) {
      throw new Error(`${key} requires a canonical absolute path.`)
    }
    let target: string
    try {
      target = realpathSync(value)
      if (target !== value || !path.dirname(target).split(path.sep).filter(Boolean).length) {
        throw new Error('use a pinned canonical path, never a current symlink')
      }
      if (roots.some(root => below(root, target) || below(target, root))) throw new Error('overlaps protected RCM storage')
      const stat = statSync(target)
      if (process.platform !== 'win32' && (stat.mode & 0o022)) throw new Error('artifact root must not be group/world-writable')
      if (type === 'node' ? !stat.isFile() || !(stat.mode & 0o111) : !stat.isDirectory()) {
        throw new Error(type === 'node' ? 'not an executable regular file' : 'not a directory')
      }
      if (type === 'node' && path.basename(target).toLowerCase() !== (process.platform === 'win32' ? 'node.exe' : 'node')) {
        throw new Error('executable must be named node so jobs can reuse it through PATH')
      }
      accessSync(target, constants.R_OK | (type === 'dir' && process.platform === 'win32' ? 0 : constants.X_OK))
      if (type === 'dir' && process.platform === 'linux') {
        mountInfo ??= readFileSync('/proc/self/mountinfo', 'utf8')
        if (hasNestedLinuxMount(target, mountInfo)) throw new Error('artifact directory contains a nested mount')
      }
      if (key === 'RCM_SHARED_NPM_DIR') {
        for (const bin of ['npm-cli.js', 'npx-cli.js']) {
          const cli = realpathSync(path.join(target, 'bin', bin))
          if (!below(target, cli) || !statSync(cli).isFile()) throw new Error('npm and npx entry points must be inside the artifact directory')
          accessSync(cli, constants.R_OK)
        }
      }
    } catch (error) {
      const reason = error instanceof Error && !('code' in error) ? error.message : 'could not read artifact'
      throw new Error(`Invalid ${key}: ${reason}.`)
    }
    return target
  }
  return {
    node: pin(artifacts.node, 'RCM_SHARED_NODE', 'node'),
    npm: pin(artifacts.npm, 'RCM_SHARED_NPM_DIR', 'dir'),
    dsh: pin(artifacts.dsh, 'RCM_SHARED_DSH_DIR', 'dir'),
    packages: pin(artifacts.packages, 'RCM_SHARED_PACKAGE_ARCHIVES', 'dir'),
  }
}
