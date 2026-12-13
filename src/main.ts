import {Plugin, requireApiVersion, TExternalFile, TFile} from "obsidian";
import {BulkPropertiesSettingTab, BulkPropertiesSettings, DEFAULT_SETTINGS} from "./settings";
import {PROPERTY_TYPES} from "./property-types";
import {BulkEditModal} from "./bulk-edit-modal";
import {deselectAll} from "./deselect-all";
import {getSelectedFiles} from "./files";
import {removeSelectionProperty} from "./remove-selection-property";
import {isFileSelected, setSelection} from "./toggle-selection";

export default class BulkPropertiesPlugin extends Plugin {
	declare settings: BulkPropertiesSettings;
	private statusBarEl: HTMLElement | null = null;
	private statusBarTimer: number | null = null;
	private saveQueue: Promise<void> = Promise.resolve();

	override async onload() {
		await this.loadSettings();

		this.statusBarEl = this.addStatusBarItem();

		this.addRibbonIcon("list-checks", "Bulk edit selected notes", () => {
			new BulkEditModal(this.app, this).open();
		});

		this.addCommand({
			id: "bulk-edit-selected",
			name: "Bulk edit selected notes",
			callback: () => {
				new BulkEditModal(this.app, this).open();
			},
		});

		this.addCommand({
			id: "deselect-all",
			name: "Deselect all notes",
			callback: () => {
				void deselectAll(this);
			},
		});

		this.addCommand({
			id: "remove-selection-property",
			name: "Remove selection property from all notes",
			callback: () => {
				removeSelectionProperty(this);
			},
		});

		this.addSettingTab(new BulkPropertiesSettingTab(this.app, this));

		this.registerEvent(
			this.app.metadataCache.on("changed", () => {
				this.debouncedUpdateStatusBar();
			}),
		);

		this.registerEvent(
			this.app.vault.on("delete", () => {
				this.debouncedUpdateStatusBar();
			}),
		);

		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu) => {
				menu.addItem((item) => {
					item.setTitle("Bulk edit selected notes")
						.setIcon("list-checks")
						.onClick(() => {
							new BulkEditModal(this.app, this).open();
						});
				});
			}),
		);

		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				if (!(file instanceof TFile) || file.extension !== "md") return;
				// Notes opened from outside the vault are also TFiles, and
				// selecting one would write to it. The class does not exist
				// before 1.14.4, so check the version first.
				if (requireApiVersion("1.14.4") && file instanceof TExternalFile) return;
				const selProp = this.settings.selectionProperty;
				const selected = isFileSelected(this.app, file, selProp);
				menu.addItem((item) => {
					item.setTitle(selected ? "Deselect for bulk edit" : "Select for bulk edit")
						.setIcon("list-checks")
						.onClick(() => {
							void setSelection(
								this.app,
								file,
								selProp,
								!selected,
								() => this.updateStatusBar(),
							);
						});
				});
			}),
		);

		this.app.workspace.onLayoutReady(() => {
			this.updateStatusBar();
		});
	}

	override onunload() {
		if (this.statusBarTimer !== null && this.statusBarEl) {
			this.statusBarEl.win.clearTimeout(this.statusBarTimer);
			this.statusBarTimer = null;
		}
	}

	private debouncedUpdateStatusBar(): void {
		if (!this.statusBarEl) return;
		const win = this.statusBarEl.win;
		if (this.statusBarTimer !== null) {
			win.clearTimeout(this.statusBarTimer);
		}
		this.statusBarTimer = win.setTimeout(() => {
			this.statusBarTimer = null;
			this.updateStatusBar();
		}, 500);
	}

	updateStatusBar(): void {
		if (!this.statusBarEl) return;
		if (!this.settings.showStatusBarCount) {
			this.statusBarEl.empty();
			return;
		}
		const count = getSelectedFiles(
			this.app,
			this.settings.selectionProperty,
		).length;
		if (count > 0) {
			this.statusBarEl.setText(
				`${count} note${count === 1 ? "" : "s"} selected`,
			);
		} else {
			this.statusBarEl.empty();
		}
	}

	async loadSettings() {
		this.settings = Object.assign(
			{}, DEFAULT_SETTINGS,
			await this.loadData() as Partial<BulkPropertiesSettings>,
		);

		if (typeof this.settings.selectionProperty !== "string"
			|| this.settings.selectionProperty.trim() === "") {
			this.settings.selectionProperty = DEFAULT_SETTINGS.selectionProperty;
		}

		if (typeof this.settings.showLargeOperationWarning !== "boolean") {
			this.settings.showLargeOperationWarning =
				DEFAULT_SETTINGS.showLargeOperationWarning;
		}

		if (!Array.isArray(this.settings.properties)) {
			this.settings.properties = [];
		} else {
			const validTypes: ReadonlySet<string> = new Set(PROPERTY_TYPES);
			const before = this.settings.properties.length;
			this.settings.properties = this.settings.properties.filter(
				(p): p is typeof p =>
					typeof p === "object"
					&& p !== null
					&& typeof p.name === "string"
					&& p.name.trim() !== ""
					&& validTypes.has(p.type),
			);
			if (this.settings.properties.length < before) {
				console.warn(
					`bulk-properties: discarded ${before - this.settings.properties.length} malformed property entries from settings`,
				);
			}

			// Names key the settings tab's list mutations, so duplicates
			// from a hand-edited data.json must not survive load.
			const seenNames = new Set<string>();
			this.settings.properties = this.settings.properties.filter(p => {
				if (seenNames.has(p.name)) {
					console.warn(
						`bulk-properties: discarded duplicate property "${p.name}" from settings`,
					);
					return false;
				}
				seenNames.add(p.name);
				return true;
			});
		}
	}

	/**
	 * Serializes settings writes through a queue with copy-on-write
	 * semantics. Builds a candidate snapshot per call; only assigns
	 * it to `this.settings` after persistence succeeds.
	 */
	updateSetting<K extends keyof BulkPropertiesSettings>(
		key: K,
		value: BulkPropertiesSettings[K],
	): Promise<void> {
		return this.updateSettingWith(key, () => value);
	}

	/**
	 * Like updateSetting, but computes the new value from the latest
	 * saved settings once the queued write runs, so rapid updates to the
	 * same key compose instead of overwriting each other with values
	 * derived from stale snapshots.
	 */
	updateSettingWith<K extends keyof BulkPropertiesSettings>(
		key: K,
		compute: (current: BulkPropertiesSettings[K]) => BulkPropertiesSettings[K],
	): Promise<void> {
		const save = this.saveQueue.then(async () => {
			const candidate = {...this.settings, [key]: compute(this.settings[key])};
			await this.saveData(candidate);
			this.settings = candidate;
		});
		this.saveQueue = save.then(() => {}, () => {});
		return save;
	}
}
