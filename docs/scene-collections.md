# Scene Collections & Archive (`.zip`)

LiveOverlay mendukung fitur **Scene Collection** ala OBS Studio: hanya **satu collection yang aktif** pada satu waktu, sehingga URL OBS Browser Source (`/overlay.html?scene=<id>`) tidak berubah, dan Control Panel (`/control`) otomatis menampilkan grup kontrol milik collection yang sedang aktif.

---

## Cara Menggunakan di Editor

Di header editor (sebelah kiri selector scene), terdapat tombol switcher **Collection** (mis. `Default ▾`) yang membentuk breadcrumb:

`[Collection ▾] / [Scene ▾] [Scene Name] [⋯]`

Klik tombol Collection untuk membuka menu:

- **Daftar Collection**: klik nama collection untuk langsung berpindah (editor akan meminta konfirmasi jika masih ada perubahan yang belum disimpan).
- **New Collection**: membuat collection baru yang bersih dengan satu scene kosong default.
- **Rename Collection**: mengganti nama tampilan collection tanpa mengubah `id` maupun URL OBS scene di dalamnya.
- **Duplicate Collection**: menyalin seluruh scene dari collection aktif ke collection baru.
- **Export Archive (`.zip`)**: mengunduh file `.zip` self-contained berisi scene, aset gambar yang direferensikan, dan state Control Panel yang terkait.
- **Import Archive (`.zip` / `.json`)**: mengimpor kembali file archive `.zip` (atau file `scenes.json` biasa), memulihkan aset & state Control Panel, lalu langsung mengaktifkannya.
- **Delete Collection**: menghapus collection aktif (tidak tersedia jika hanya tersisa 1 collection). Terdapat opsi centang untuk ikut menghapus file di `public/uploads/` yang **tidak dipakai oleh collection lain**.

Di menu **Scene Actions (`⋯`)**, tersedia juga aksi **Move Scene to…** untuk memindahkan scene ke collection lain (aktif saat terdapat minimal 2 collection).

> Di halaman `/control`, badge kecil di samping judul **Control Panel** menampilkan nama collection yang sedang aktif.

---

## Struktur File Archive (`.zip`)

Setiap file archive `.zip` (misalnya `F1-2026.zip` atau `Gaming.zip`) berisi:

```text
<NamaCollection>.zip
├── manifest.json        # { formatVersion: 1, name, exportedAt, sceneCount, assetCount }
├── scenes.json          # Array SceneData[] dalam collection tersebut
├── control-state.json   # Slice opsional khusus grup yang dipakai scene di collection ini
└── uploads/             # Gambar `/uploads/*` yang benar-benar direferensikan oleh scene
```

### Bagaimana Seamless Restore Bekerja

Saat archive `.zip` di-import kembali (bahkan setelah `public/uploads/` dibersihkan atau pindah komputer):

1. **Aset gambar (`/uploads/*`)** — semua file di dalam folder `uploads/` di zip ditulis kembali ke `public/uploads/` dengan nama file asli yang persis sama sehingga `el.src` tidak putus. Jika file dengan nama sama sudah ada di disk, file tersebut dilewati (tidak ditimpa).
2. **Scene & OBS URL** — semua scene dinormalisasi melalui `normalizeScene()` dengan mempertahankan `id` (slug) aslinya, jadi Browser Source OBS (`/overlay.html?scene=po2`, `/overlay.html?scene=outro`, dll.) langsung kembali aktif.
3. **Control Panel State (`control-state.json`)** — saat export, hanya grup yang dipakai oleh scene di collection tersebut yang disimpan (`counters`, `eventStates` lengkap dengan `options` & `colors`, `timers` dalam kondisi paused agar tidak loncat waktu, `texts`, `hiddenControls`, `textOverrides` seperti prefix/suffix, `collapsedPanels`, dan `panelOrder`). Saat import:
   - Grup yang belum ada di `control-state.json` lokal langsung dipulihkan penuh.
   - Jika grup `eventStates` kebetulan sudah ada, `options` dan `colors` yang kurang digabungkan tanpa menimpa `value` yang sedang aktif.
   - File orphan di `public/uploads/` yang tidak direferensikan oleh scene manapun **tidak ikut dimasukkan** ke dalam `.zip`.

Jika nama collection yang di-import sudah ada di daftar lokal, sistem otomatis memberi akhiran unik seperti `F1 2026 (2)`.

---

## Lokasi File Lokal

Folder lokal berikut di-gitignore karena berisi data kerja pengguna:

| Path | Fungsi |
|------|--------|
| `collections/index.json` | Daftar collection yang ada dan `activeId` saat ini. |
| `collections/<id>.json` | Daftar scene (`SceneData[]`) milik masing-masing collection. |
| `archives/` | Folder opsional untuk menyimpan backup lokal `.zip` (mis. `archives/F1-2026.zip`, `archives/Gaming.zip`). |
| `public/uploads/` | File gambar hasil upload yang sedang tersedia di server. |

### Migrasi Otomatis dari `scenes.json`

Jika `collections/index.json` belum ada saat server dijalankan tetapi `scenes.json` lama masih ada, `CollectionStore` otomatis menyalin isinya ke `collections/default.json` dengan nama collection `Default` tanpa menghapus `scenes.json` lama.

---

## API Endpoints

Seluruh endpoint mutating (dan `GET /api/collections/:id/export`) mengikuti konfigurasi auth `SETTINGS_SECRET` jika diaktifkan.

| Method | Endpoint | Keterangan |
|--------|----------|------------|
| `GET` | `/api/collections` | Daftar collection, jumlah scene, dan `activeId`. |
| `POST` | `/api/collections` | Buat collection baru (`{ name, duplicateFromId?, activate? }`). |
| `POST` | `/api/collections/:id/activate` | Jadikan collection `:id` sebagai collection aktif. |
| `PATCH` | `/api/collections/:id` | Ubah nama collection (`{ name }`). |
| `DELETE` | `/api/collections/:id` | Hapus collection (query `?cleanUnusedAssets=1` opsional). |
| `POST` | `/api/collections/:id/move-scene` | Pindahkan scene ke collection lain (`{ sceneId, targetCollectionId }`). |
| `GET` | `/api/collections/:id/export` | Unduh archive `.zip` self-contained. |
| `POST` | `/api/collections/import` | Upload multipart field `file` (`.zip` atau `.json`, maks 50 MB); opsional `overwriteControlState=true`. |

`GET /api/scenes` juga menyertakan properti tambahan `collection: { id, name }` agar editor dan `/control` mengetahui collection yang sedang aktif.

---

## Backup & Pemulihan Manual

- File `.zip` dibuat memakai format **PKZIP standar** (`STORE` untuk gambar terkompresi, `DEFLATE` untuk JSON/SVG) sehingga bisa dibuka, dicek, dan diekstrak langsung di Windows Explorer, macOS Archive Utility, maupun 7-Zip.
- Untuk kembali ke musim lama (misalnya `F1 2026`):
  1. Buka editor → klik tombol Collection (`Default ▾`).
  2. Klik **Import Archive (`.zip` / `.json`)** → pilih `archives/F1-2026.zip`.
  3. Scene `po2` & `outro`, seluruh gambar `/uploads/`, serta tombol & warna Control Panel langsung pulih.
  4. Setelah selesai, kamu bisa switch kembali ke collection lain atau menghapus collection sementara tersebut dengan centang opsi pembersihan aset agar `public/uploads/` tetap bersih.
