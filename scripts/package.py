#!/usr/bin/env python3
"""Build the native Cursor plugin ZIP."""
import json
from pathlib import Path
from subprocess import run
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parents[1]
package = json.loads((root / 'package.json').read_text())
destination = root / 'dist'
destination.mkdir(exist_ok=True)
plugin_output = destination / f"{package['name']}-{package['version']}-plugin.zip"


def add_item(archive, source, archive_path):
    """Add a file or directory as regular files, never as local symlinks."""
    if source.is_file():
        archive.write(source, archive_path)
        return
    for file in sorted(source.rglob('*')):
        if file.is_file() and '__pycache__' not in file.parts:
            archive.write(file, archive_path / file.relative_to(source))


def runtime_dependencies():
    """Return the installed production packages needed by the InputKit adapter."""
    input_kit = (root / 'node_modules/@worklouder/input-kit').resolve()
    if not (input_kit / 'dist/cjs/index.js').is_file():
        raise RuntimeError('Install the project dependencies before packaging')
    input_package = json.loads((input_kit / 'package.json').read_text())
    runtime_fields = ['dependencies', 'optionalDependencies', 'peerDependencies']
    if input_package.get('name') != '@worklouder/input-kit' or any(input_package.get(field) for field in runtime_fields):
        raise RuntimeError('Installed InputKit package has an unexpected runtime contract')

    return [
        (input_kit, Path('node_modules/@worklouder/input-kit'),
         ['package.json', 'LICENSE', 'NOTICE', 'README.md', 'dist', 'docs', 'examples']),
    ]


def add_runtime_dependencies(archive, prefix):
    for package_root, package_path, items in runtime_dependencies():
        for item in items:
            source = package_root / item
            if source.exists():
                add_item(archive, source, prefix / package_path / item)


plugin_items = ['.cursor-plugin', 'assets', 'commands', 'src',
                'README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE']


def build_plugin(output):
    prefix = Path(package['name'])
    with ZipFile(output, 'w', ZIP_DEFLATED) as archive:
        for item in plugin_items:
            source = root / item
            add_item(archive, source, prefix / item)
        add_item(archive, root / 'mcp.json', prefix / 'mcp.json')
        add_item(archive, root / 'hooks/hooks.json', prefix / 'hooks/hooks.json')
        add_item(archive, root / 'scripts/run-cursor', prefix / 'scripts/run-cursor')
        windows_launcher = (root / 'scripts/run-cursor.cmd').read_text().replace('\r\n', '\n').replace('\n', '\r\n')
        archive.writestr(str(prefix / 'scripts/run-cursor.cmd'), windows_launcher)
        add_runtime_dependencies(archive, prefix)
    print(output)


build_plugin(plugin_output)


def platform_layer(platform):
    """The bundled layer as the plugin installs it on this platform (src/resources/layers/platform.cjs)."""
    script = "process.stdout.write(JSON.stringify(require(process.argv[1]).cursorLayer(process.argv[2]), null, 2) + '\\n')"
    return run(['node', '-e', script, str(root / 'src/resources/layers/platform.cjs'), platform],
               check=True, capture_output=True, text=True).stdout


for suffix, platform in [('', 'darwin'), ('-windows', 'win32')]:
    layer_output = destination / f"cursor-default-layer-{package['version']}{suffix}.json"
    layer_output.write_text(platform_layer(platform))
    print(layer_output)
