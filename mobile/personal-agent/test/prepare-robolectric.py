"""Fetch and verify the pinned Robolectric classpath for the companion UI test."""
import concurrent.futures
import hashlib
from pathlib import Path
import subprocess
import sys
import zipfile

ROOT = Path(sys.argv[1]).resolve()
GOOGLE = 'https://dl.google.com/dl/android/maven2'
CENTRAL = 'https://repo.maven.apache.org/maven2'


def download(pair):
    expected, coordinate = pair.split()
    group, artifact, version = coordinate.split(':')
    android_x = group.startswith('androidx.')
    server = GOOGLE if android_x else CENTRAL
    filename = f'{artifact}-{version}' + ('.aar' if android_x else '.jar')
    directory = ROOT / ('sdk' if artifact == 'android-all-instrumented' else 'deps')
    directory.mkdir(exist_ok=True, parents=True)
    target = directory / filename
    candidate = target
    if not target.exists():
        candidate = directory / (filename + '.part')
        url = '/'.join([server, group.replace('.', '/'), artifact, version, filename])
        subprocess.run(['curl', '--proto', '=https', '-fsSL', '--retry', '2',
                        '--max-time', '240', url, '-o', str(candidate)], check=True)
    digest = hashlib.sha256()
    with candidate.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b''):
            digest.update(chunk)
    if digest.hexdigest() != expected:
        raise ValueError('Incorrect checksum for ' + filename)
    if candidate != target:
        candidate.replace(target)
    if android_x:
        with zipfile.ZipFile(target) as archive:
            target = target.with_suffix('.jar')
            target.write_bytes(archive.read('classes.jar'))
    return target


if __name__ == '__main__':
    pins = Path(__file__).with_name('robolectric.sha256').read_text().splitlines()
    with concurrent.futures.ThreadPoolExecutor(4) as workers:
        approved = set(workers.map(download, pins))
    jars = {item for folder in ['sdk', 'deps'] for item in (ROOT / folder).glob('*.jar')}
    if jars != approved:
        raise ValueError('Use a dedicated ROBO_TOOLS directory free of extra jars')
    print('Verified', len(approved), 'Robolectric and Android dependencies')
