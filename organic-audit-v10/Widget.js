define([
  "dojo/_base/declare",
  "dojo/_base/lang",
  "dojo/on",
  "dojo/Deferred",
  "dojo/promise/all",
  "jimu/BaseWidget",
  "esri/toolbars/draw",
  "esri/toolbars/edit",
  "esri/graphic",
  "esri/layers/GraphicsLayer",
  "esri/tasks/query",
  "esri/tasks/QueryTask",
  "esri/symbols/SimpleFillSymbol",
  "esri/symbols/SimpleLineSymbol",
  "esri/Color",
  "esri/geometry/Polygon",
  "esri/geometry/Extent",
  "esri/SpatialReference",
  "esri/geometry/geometryEngine",
  "esri/geometry/webMercatorUtils",
  "esri/request",
  "esri/IdentityManager"
], function (
  declare,
  lang,
  on,
  Deferred,
  all,
  BaseWidget,
  Draw,
  Edit,
  Graphic,
  GraphicsLayer,
  Query,
  QueryTask,
  SimpleFillSymbol,
  SimpleLineSymbol,
  Color,
  Polygon,
  Extent,
  SpatialReference,
  geometryEngine,
  webMercatorUtils,
  esriRequest,
  esriId
) {
  return declare([BaseWidget], {
    baseClass: "oa-widget",

    _mode: "orange", // "orange" | "green"
    _drawToolbar: null,
    _editToolbar: null,
    _sketchLayer: null,
    _mapClickHandle: null,
    _currentMapGeom: null,
    _current3826Poly: null,
    _editingOid: null,
    _layerMetaCache: null,
    _lastSettleSummary: null,
    _lastSettleDetails: null,
    _isDrawingActive: false,
    _isPickingActive: false,
    _isEditingActive: false,
    _popupRestoreTimer: null,
    _previewQuerySeq: 0,
    _previewParcelItems: null,
    _previewPromise: null,
    _previewFailed: false,
    _signedInCredential: null,
    _resolvedUsername: null,
    _SNAP_RECOMMEND_SCALE: 2500,
    _snapTooltipNode: null,
    _snapMoveHandle: null,
    _snapOutHandle: null,
    _snappingConfigured: false,

    postCreate: function () {
      this.inherited(arguments);
      this._layerMetaCache = {};
      this._previewParcelItems = [];
      this._sketchLayer = new GraphicsLayer({ id: "oa_sketch_layer_" + this.id });
      this.map.addLayer(this._sketchLayer);

      this._drawToolbar = new Draw(this.map);
      this.own(on(this._drawToolbar, "draw-complete", lang.hitch(this, this._onDrawComplete)));

      this._editToolbar = new Edit(this.map);
      var onEditChanged = lang.hitch(this, function () {
        if (this._sketchLayer.graphics.length > 0) {
          this._processGeometry(this._sketchLayer.graphics[0].geometry, true);
        }
      });
      ["graphic-move-stop", "vertex-move-stop", "vertex-delete", "vertex-add"].forEach(lang.hitch(this, function (evName) {
        this.own(on(this._editToolbar, evName, onEditChanged));
      }));

      this._initThresholdInputs();
      this._renderReasonChips();
      this._updateUserStrip();
      this._initUserIdentity();
      this._prefetchAllLayerMeta();
      if (this.map && typeof this.map.on === "function") {
        this.own(this.map.on("zoom-end", lang.hitch(this, this._updateScaleSnapWarning)));
      }
      this._ensureSnappingEnabled();
    },

    onSignIn: function (credential) {
      this._signedInCredential = credential || null;
      if (credential && credential.userId) {
        this._setResolvedUsername(credential.userId);
      } else {
        this._updateUserStrip();
      }
    },

    onSignOut: function () {
      this._signedInCredential = null;
      this._resolvedUsername = null;
      this._updateUserStrip();
    },

    onClose: function () {
      this._deactivateToolbars();
      this._setActionButtonState(null);
      this._setWebMapPopupEnabled(true);
    },

    destroy: function () {
      this._deactivateToolbars();
      this._setWebMapPopupEnabled(true);
      if (this._snapTooltipNode && this._snapTooltipNode.parentNode) {
        this._snapTooltipNode.parentNode.removeChild(this._snapTooltipNode);
      }
      this._snapTooltipNode = null;
      if (this._sketchLayer && this.map) {
        this.map.removeLayer(this._sketchLayer);
      }
      this.inherited(arguments);
    },

    _clearPopupRestoreTimer: function () {
      if (this._popupRestoreTimer !== null) {
        clearTimeout(this._popupRestoreTimer);
        this._popupRestoreTimer = null;
      }
    },

    _setWebMapPopupEnabled: function (enabled) {
      this._clearPopupRestoreTimer();
      try {
        if (this.map && typeof this.map.setInfoWindowOnClick === "function") {
          this.map.setInfoWindowOnClick(Boolean(enabled));
        }
        if (!enabled && this.map && this.map.infoWindow && typeof this.map.infoWindow.hide === "function") {
          this.map.infoWindow.hide();
        }
      } catch (e) {}
    },

    _schedulePopupRestore: function (delayMs) {
      this._clearPopupRestoreTimer();
      this._popupRestoreTimer = setTimeout(lang.hitch(this, function () {
        this._popupRestoreTimer = null;
        if (!this._isDrawingActive && !this._isPickingActive && !this._isEditingActive) {
          this._setWebMapPopupEnabled(true);
        }
      }), delayMs || 350);
    },

    _deactivateToolbars: function () {
      this._isDrawingActive = false;
      this._isPickingActive = false;
      this._isEditingActive = false;
      this._unbindSnapCursorHints();
      this._updateScaleSnapWarning();
      if (this._drawToolbar) {
        this._drawToolbar.deactivate();
      }
      if (this._editToolbar) {
        this._editToolbar.deactivate();
      }
      if (this._mapClickHandle) {
        this._mapClickHandle.remove();
        this._mapClickHandle = null;
      }
    },

    _ensureSnappingEnabled: function () {
      if (this._snappingConfigured) {
        return;
      }
      try {
        if (this.map && typeof this.map.enableSnapping === "function") {
          this.map.enableSnapping({ alwaysSnap: false, tolerance: 12 });
          this._snappingConfigured = true;
        }
      } catch (e) {}
    },

    _getSnapCursorHint: function (scale, ctrlKey) {
      if (ctrlKey) {
        return { text: "已啟用邊線吸附（放開 Ctrl 取消）", cls: "oa-snap-tooltip is-snapping" };
      }
      if (scale && scale > this._SNAP_RECOMMEND_SCALE) {
        return { text: "目前比例尺較小，建議先放大再按住 Ctrl 吸附邊線", cls: "oa-snap-tooltip is-warn" };
      }
      return { text: "按住 Ctrl 可吸附地籍邊線／節點", cls: "oa-snap-tooltip" };
    },

    _showSnapTooltip: function (evt) {
      if (typeof document === "undefined" || !document.body) {
        return;
      }
      if (!this._snapTooltipNode) {
        this._snapTooltipNode = document.createElement("div");
        this._snapTooltipNode.className = "oa-snap-tooltip";
        this._snapTooltipNode.style.display = "none";
        document.body.appendChild(this._snapTooltipNode);
      }
      var scale = (this.map && typeof this.map.getScale === "function") ? Math.round(this.map.getScale() || 0) : 0;
      var hint = this._getSnapCursorHint(scale, Boolean(evt && evt.ctrlKey));
      this._snapTooltipNode.textContent = hint.text;
      this._snapTooltipNode.className = hint.cls;
      var cx = (evt && typeof evt.clientX === "number") ? evt.clientX : 0;
      var cy = (evt && typeof evt.clientY === "number") ? evt.clientY : 0;
      this._snapTooltipNode.style.left = (cx + 14) + "px";
      this._snapTooltipNode.style.top = (cy + 16) + "px";
      this._snapTooltipNode.style.display = "block";
    },

    _hideSnapTooltip: function () {
      if (this._snapTooltipNode) {
        this._snapTooltipNode.style.display = "none";
      }
    },

    _bindSnapCursorHints: function () {
      this._unbindSnapCursorHints();
      if (this.map && typeof this.map.on === "function") {
        this._snapMoveHandle = this.map.on("mouse-move", lang.hitch(this, function (evt) {
          if (this._isDrawingActive || this._isEditingActive) {
            this._showSnapTooltip(evt);
          } else {
            this._hideSnapTooltip();
          }
        }));
        this._snapOutHandle = this.map.on("mouse-out", lang.hitch(this, this._hideSnapTooltip));
      }
    },

    _unbindSnapCursorHints: function () {
      if (this._snapMoveHandle) {
        this._snapMoveHandle.remove();
        this._snapMoveHandle = null;
      }
      if (this._snapOutHandle) {
        this._snapOutHandle.remove();
        this._snapOutHandle = null;
      }
      this._hideSnapTooltip();
    },

    _updateScaleSnapWarning: function () {
      if (!this.scaleWarnBox || !this.scaleWarnText) {
        return;
      }
      if ((this._isDrawingActive || this._isEditingActive) && this.map && typeof this.map.getScale === "function") {
        var scale = Math.round(this.map.getScale() || 0);
        if (scale > this._SNAP_RECOMMEND_SCALE) {
          this.scaleWarnText.textContent = "目前比例尺約 1:" + scale.toLocaleString() + "，按住 Ctrl 吸附邊線精準度較低，建議先放大至 1:2,500 以內。";
          this.scaleWarnBox.style.display = "flex";
          return;
        }
      }
      this.scaleWarnBox.style.display = "none";
    },

    _onZoomToSnapScale: function () {
      if (this.map && typeof this.map.setScale === "function") {
        this.map.setScale(1500);
      }
    },

    _EDGE_PRESET_DESCS: {
      auto: "手繪微幅凸出鄰地（< 1 m²，或 < 25 m² 且占該框 < 5%）自動略過；真實大面積跨多筆地號仍會保留扣除。",
      dominant: "每張圖框只扣除重疊面積最大的那一筆地籍，其餘鄰地略過（適合單筆獨立田區，不希望分拆到鄰地時使用）。",
      strict: "只要圖框與地籍有空間重疊就全數計入扣除（0 m² / 0%），適合圖框已精準貼齊地籍線時使用。",
      custom: "手動微調下方壓邊面積、占比與多地籍歸屬方式，設定會同時套用於「查核繪製」自動切除與「對地籍結算」。"
    },

    _initThresholdInputs: function () {
      if (this.inputSliverM2 && this.config.sliverThresholdM2 !== undefined) {
        this.inputSliverM2.value = String(this.config.sliverThresholdM2);
      }
      if (this.inputProtrudeM2 && this.config.protrudeMaxM2 !== undefined) {
        this.inputProtrudeM2.value = String(this.config.protrudeMaxM2);
      }
      if (this.inputProtrudePct && this.config.protrudeMaxPct !== undefined) {
        this.inputProtrudePct.value = String(this.config.protrudeMaxPct);
      }
      if (this.selectAttributionMode && this.config.attributionMode) {
        this.selectAttributionMode.value = this.config.attributionMode;
      }
      if (this.selectEdgePreset) {
        var t = this._getThresholdSettings();
        var attrMode = this.selectAttributionMode ? this.selectAttributionMode.value : (this.config.attributionMode || "threshold");
        var preset = "custom";
        if (attrMode === "dominant") {
          preset = "dominant";
        } else if (t.minSliverM2 === 0 && t.maxProtrudeM2 === 0 && t.maxProtrudePct === 0) {
          preset = "strict";
        } else if (t.minSliverM2 === 1 && t.maxProtrudeM2 === 25 && t.maxProtrudePct === 5) {
          preset = "auto";
        }
        this.selectEdgePreset.value = preset;
        this._applyEdgePreset(preset, false);
      }
    },

    _applyEdgePreset: function (preset, refreshPreview) {
      if (preset === "auto") {
        if (this.inputSliverM2) this.inputSliverM2.value = "1.0";
        if (this.inputProtrudeM2) this.inputProtrudeM2.value = "25";
        if (this.inputProtrudePct) this.inputProtrudePct.value = "5";
        if (this.selectAttributionMode) this.selectAttributionMode.value = "threshold";
      } else if (preset === "dominant") {
        if (this.inputSliverM2) this.inputSliverM2.value = "1.0";
        if (this.inputProtrudeM2) this.inputProtrudeM2.value = "0";
        if (this.inputProtrudePct) this.inputProtrudePct.value = "0";
        if (this.selectAttributionMode) this.selectAttributionMode.value = "dominant";
      } else if (preset === "strict") {
        if (this.inputSliverM2) this.inputSliverM2.value = "0";
        if (this.inputProtrudeM2) this.inputProtrudeM2.value = "0";
        if (this.inputProtrudePct) this.inputProtrudePct.value = "0";
        if (this.selectAttributionMode) this.selectAttributionMode.value = "threshold";
      }

      if (this.customEdgeBox) {
        this.customEdgeBox.style.display = (preset === "custom") ? "block" : "none";
      }
      if (this.edgePresetDesc) {
        this.edgePresetDesc.textContent = this._EDGE_PRESET_DESCS[preset] || this._EDGE_PRESET_DESCS.auto;
      }
      if (refreshPreview) {
        this._onThresholdChanged();
      }
    },

    _onEdgePresetChanged: function () {
      var preset = this.selectEdgePreset ? this.selectEdgePreset.value : "auto";
      this._applyEdgePreset(preset, true);
    },

    _getThresholdSettings: function () {
      var minSliverM2 = this.inputSliverM2 ? parseFloat(this.inputSliverM2.value) : parseFloat(this.config.sliverThresholdM2);
      var maxProtrudeM2 = this.inputProtrudeM2 ? parseFloat(this.inputProtrudeM2.value) : parseFloat(this.config.protrudeMaxM2);
      var maxProtrudePct = this.inputProtrudePct ? parseFloat(this.inputProtrudePct.value) : parseFloat(this.config.protrudeMaxPct);
      if (isNaN(minSliverM2) || minSliverM2 < 0) minSliverM2 = 1.0;
      if (isNaN(maxProtrudeM2) || maxProtrudeM2 < 0) maxProtrudeM2 = 25.0;
      if (isNaN(maxProtrudePct) || maxProtrudePct < 0) maxProtrudePct = 5.0;
      return {
        minSliverM2: minSliverM2,
        maxProtrudeM2: maxProtrudeM2,
        maxProtrudePct: maxProtrudePct
      };
    },

    _isProtrusionSliver: function (interM2, pctOfDraw, thresholds) {
      if (interM2 < thresholds.minSliverM2) {
        return true;
      }
      if (thresholds.maxProtrudeM2 > 0 && thresholds.maxProtrudePct > 0) {
        return interM2 < thresholds.maxProtrudeM2 && pctOfDraw < thresholds.maxProtrudePct;
      }
      return false;
    },

    _onThresholdChanged: function () {
      if (this._currentMapGeom && this._current3826Poly) {
        this._queryParcelPreview(this._currentMapGeom, this._current3826Poly);
      }
    },

    _setResolvedUsername: function (name) {
      var trimmed = (typeof name === "string") ? name.replace(/^\s+|\s+$/g, "") : "";
      if (trimmed && trimmed !== "unknown" && trimmed !== "portal_user") {
        if (this._resolvedUsername !== trimmed) {
          this._resolvedUsername = trimmed;
          this._updateUserStrip();
        }
      }
    },

    _scanEsriIdCredentials: function () {
      try {
        if (!esriId || !esriId.credentials || !esriId.credentials.length) {
          return "";
        }
        var portalUrl = (this.appConfig && this.appConfig.portalUrl) ? this.appConfig.portalUrl : "";
        var i, c;
        for (i = 0; i < esriId.credentials.length; i++) {
          c = esriId.credentials[i];
          if (c && c.userId && portalUrl && c.server && c.server.indexOf(portalUrl) === 0) {
            return c.userId;
          }
        }
        for (i = 0; i < esriId.credentials.length; i++) {
          c = esriId.credentials[i];
          if (c && c.userId) {
            return c.userId;
          }
        }
      } catch (e) {}
      return "";
    },

    _initUserIdentity: function () {
      try {
        if (esriId && typeof esriId.on === "function") {
          this.own(esriId.on("credential-create", lang.hitch(this, function (ev) {
            if (ev && ev.credential && ev.credential.userId) {
              this._setResolvedUsername(ev.credential.userId);
            }
          })));
        }
      } catch (e) {}

      var portalUrl = (this.appConfig && this.appConfig.portalUrl) ? this.appConfig.portalUrl.replace(/\/+$/, "") : "";
      try {
        if (esriId && typeof esriId.checkSignInStatus === "function" && portalUrl) {
          var sharingUrl = portalUrl + "/sharing/rest";
          var statusRes = esriId.checkSignInStatus(sharingUrl);
          var p = (statusRes && statusRes.promise) ? statusRes.promise : statusRes;
          if (p && typeof p.then === "function") {
            p.then(lang.hitch(this, function (cred) {
              if (cred && cred.userId) {
                this._setResolvedUsername(cred.userId);
              }
            }), function () {});
          }
        }
      } catch (e2) {}

      try {
        if (typeof require === "function") {
          require(["jimu/ConfigManager", "jimu/tokenUtils", "jimu/portalUtils"], lang.hitch(this, function (ConfigManager, tokenUtils, portalUtils) {
            try {
              var cm = ConfigManager && ConfigManager.getInstance ? ConfigManager.getInstance() : null;
              if (cm && cm.portalSelf && cm.portalSelf.user && cm.portalSelf.user.username) {
                this._setResolvedUsername(cm.portalSelf.user.username);
              }
            } catch (eCm) {}
            try {
              if (tokenUtils && portalUrl && typeof tokenUtils.getPortalCredential === "function") {
                var pc = tokenUtils.getPortalCredential(portalUrl);
                if (pc && pc.userId) {
                  this._setResolvedUsername(pc.userId);
                }
              }
            } catch (eTu) {}
            try {
              if (portalUtils && portalUrl && typeof portalUtils.getPortal === "function") {
                var portal = portalUtils.getPortal(portalUrl);
                if (portal && portal.user && portal.user.username) {
                  this._setResolvedUsername(portal.user.username);
                } else if (portal && typeof portal.getUser === "function") {
                  var credNow = this._signedInCredential || (tokenUtils && tokenUtils.getPortalCredential ? tokenUtils.getPortalCredential(portalUrl) : null);
                  if (credNow && credNow.token) {
                    portal.getUser().then(lang.hitch(this, function (u) {
                      if (u && u.username) {
                        this._setResolvedUsername(u.username);
                      }
                    }), function () {});
                  }
                }
              }
            } catch (ePu) {}
          }));
        }
      } catch (eReq) {}
    },

    _getUsername: function () {
      if (this._resolvedUsername) {
        return this._resolvedUsername;
      }
      if (this._signedInCredential && this._signedInCredential.userId) {
        return this._signedInCredential.userId;
      }
      var fromId = this._scanEsriIdCredentials();
      if (fromId) {
        this._resolvedUsername = fromId;
        return fromId;
      }
      try {
        if (this.appConfig && this.appConfig.portalSelf && this.appConfig.portalSelf.user && this.appConfig.portalSelf.user.username) {
          return this.appConfig.portalSelf.user.username;
        }
      } catch (e) {}
      return "portal_user";
    },

    _updateUserStrip: function () {
      this.autoUserText.textContent = this._getUsername();
      this.autoResultText.textContent = this._mode === "orange" ? "不合格" : "合格";
    },

    _prefetchAllLayerMeta: function () {
      var urls = [this.config.orangeTestUrl, this.config.greenTestUrl];
      urls.forEach(lang.hitch(this, function (u) {
        if (u) {
          this._fetchLayerMeta(u);
        }
      }));
    },

    _fetchLayerMeta: function (url) {
      if (this._layerMetaCache[url]) {
        var dfd = new Deferred();
        dfd.resolve(this._layerMetaCache[url]);
        return dfd;
      }
      return esriRequest({
        url: url,
        content: { f: "json" },
        handleAs: "json"
      }).then(lang.hitch(this, function (meta) {
        this._layerMetaCache[url] = meta;
        return meta;
      }));
    },

    // ====== WGS84 <-> TWD97 TM2 121 (EPSG:3826) ======
    _wgs84ToTwd97: function (lonDeg, latDeg) {
      var a = 6378137.0;
      var b = 6356752.314245179;
      var lon0 = 121.0 * Math.PI / 180.0;
      var k0 = 0.9999;
      var dx = 250000.0;
      var dy = 0.0;

      var lat = latDeg * Math.PI / 180.0;
      var lon = lonDeg * Math.PI / 180.0;

      var e2 = (a * a - b * b) / (a * a);
      var ep2 = (a * a - b * b) / (b * b);
      var sinLat = Math.sin(lat);
      var cosLat = Math.cos(lat);
      var tanLat = Math.tan(lat);

      var N = a / Math.sqrt(1.0 - e2 * sinLat * sinLat);
      var T = tanLat * tanLat;
      var C = ep2 * cosLat * cosLat;
      var A = (lon - lon0) * cosLat;

      var M = a * (
        (1.0 - e2 / 4.0 - 3.0 * e2 * e2 / 64.0 - 5.0 * e2 * e2 * e2 / 256.0) * lat
        - (3.0 * e2 / 8.0 + 3.0 * e2 * e2 / 32.0 + 45.0 * e2 * e2 * e2 / 1024.0) * Math.sin(2.0 * lat)
        + (15.0 * e2 * e2 / 256.0 + 45.0 * e2 * e2 * e2 / 1024.0) * Math.sin(4.0 * lat)
        - (35.0 * e2 * e2 * e2 / 3072.0) * Math.sin(6.0 * lat)
      );

      var x = dx + k0 * N * (
        A + (1.0 - T + C) * Math.pow(A, 3) / 6.0
        + (5.0 - 18.0 * T + T * T + 72.0 * C - 58.0 * ep2) * Math.pow(A, 5) / 120.0
      );

      var y = dy + k0 * (
        M + N * tanLat * (
          A * A / 2.0
          + (5.0 - T + 9.0 * C + 4.0 * C * C) * Math.pow(A, 4) / 24.0
          + (61.0 - 58.0 * T + T * T + 600.0 * C - 330.0 * ep2) * Math.pow(A, 6) / 720.0
        )
      );
      return [x, y];
    },

    _to3826Polygon: function (geom, fallbackWkid) {
      if (!geom || !geom.rings || !geom.rings.length) {
        return null;
      }
      var wkid = (geom.spatialReference && (geom.spatialReference.latestWkid || geom.spatialReference.wkid)) || fallbackWkid || 3857;
      if (wkid === 3826 || wkid === 102443) {
        return new Polygon({
          rings: geom.rings,
          spatialReference: { wkid: 3826 }
        });
      }
      var geoGeom = geom;
      if (wkid === 3857 || wkid === 102100) {
        var poly3857 = geom.toJson ? geom : new Polygon({
          rings: geom.rings,
          spatialReference: { wkid: 102100 }
        });
        geoGeom = webMercatorUtils.webMercatorToGeographic(poly3857);
      }
      if (!geoGeom || !geoGeom.rings) {
        return null;
      }
      var outRings = [];
      for (var i = 0; i < geoGeom.rings.length; i++) {
        var ring = geoGeom.rings[i];
        var newRing = [];
        for (var j = 0; j < ring.length; j++) {
          newRing.push(this._wgs84ToTwd97(ring[j][0], ring[j][1]));
        }
        outRings.push(newRing);
      }
      return new Polygon({
        rings: outRings,
        spatialReference: { wkid: 3826 }
      });
    },

    _planarAreaM2: function (poly3826) {
      if (!poly3826) {
        return 0;
      }
      try {
        return Math.abs(geometryEngine.planarArea(poly3826, "square-meters"));
      } catch (e) {
        return 0;
      }
    },

    _safeSimplify: function (geom) {
      if (!geom) {
        return geom;
      }
      try {
        if (typeof geometryEngine.simplify === "function") {
          return geometryEngine.simplify(geom) || geom;
        }
      } catch (e) {}
      return geom;
    },

    // ====== 頁籤與模式切換 ======
    _onSwitchTabDraw: function () {
      this.tabDrawBtn.className = "oa-tab is-active";
      this.tabExportBtn.className = "oa-tab";
      this.paneDraw.style.display = "block";
      this.paneExport.style.display = "none";
    },

    _onSwitchTabExport: function () {
      this._deactivateToolbars();
      this._setActionButtonState(null);
      this._setWebMapPopupEnabled(true);
      this.tabDrawBtn.className = "oa-tab";
      this.tabExportBtn.className = "oa-tab is-active";
      this.paneDraw.style.display = "none";
      this.paneExport.style.display = "block";
    },

    _onSelectOrangeMode: function () {
      if (this._editingOid !== null) {
        this._onResetDraft();
      }
      this._mode = "orange";
      this.btnModeOrange.className = "oa-mode-btn oa-mode-orange is-selected";
      this.btnModeGreen.className = "oa-mode-btn oa-mode-green";
      this.reasonTitle.textContent = "不合格或須扣除面積原因樣態";
      this.noteTitle.textContent = "審核備註（選填，免寫面積與姓名日期）";
      this._renderReasonChips();
      this._updateUserStrip();
      if (this._currentMapGeom) {
        this._refreshSketchGraphic();
        this._queryParcelPreview(this._currentMapGeom, this._current3826Poly);
      }
    },

    _onSelectGreenMode: function () {
      if (this._editingOid !== null) {
        this._onResetDraft();
      }
      this._mode = "green";
      this.btnModeOrange.className = "oa-mode-btn oa-mode-orange";
      this.btnModeGreen.className = "oa-mode-btn oa-mode-green is-selected";
      this.reasonTitle.textContent = "調整／合格樣態（將併入審查意見）";
      this.noteTitle.textContent = "審查意見補充（選填，免寫面積與姓名日期）";
      this._renderReasonChips();
      this._updateUserStrip();
      if (this._currentMapGeom) {
        this._refreshSketchGraphic();
        this._queryParcelPreview(this._currentMapGeom, this._current3826Poly);
      }
    },

    _renderReasonChips: function () {
      var box = this.reasonChipsBox;
      box.innerHTML = "";
      var list = this._mode === "orange" ? this.config.orangeReasons : this.config.greenReasons;
      var currentVal = this.inputReason.value || "";
      var activeParts = currentVal ? currentVal.split(/[、,，;；]/).map(function (s) { return s.trim(); }) : [];

      (list || []).forEach(lang.hitch(this, function (label) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "oa-chip" + (activeParts.indexOf(label) >= 0 ? " is-on" : "");
        btn.textContent = label;
        btn.onclick = lang.hitch(this, function () {
          var cur = (this.inputReason.value || "").trim();
          var parts = cur ? cur.split(/[、,，;；]/).map(function (s) { return s.trim(); }).filter(Boolean) : [];
          var idx = parts.indexOf(label);
          if (idx >= 0) {
            parts.splice(idx, 1);
          } else {
            parts.push(label);
          }
          this.inputReason.value = parts.join("、");
          this._renderReasonChips();
        });
        box.appendChild(btn);
      }));
    },

    // ====== 繪製與選取圖框 ======
    _setActionButtonState: function (activeAction) {
      if (this.btnStartDraw) {
        this.btnStartDraw.className = activeAction === "draw" ? "oa-btn oa-btn-primary" : "oa-btn";
      }
      if (this.btnPickFeature) {
        this.btnPickFeature.className = activeAction === "pick" ? "oa-btn oa-btn-primary" : "oa-btn";
      }
    },

    _onStartDraw: function () {
      this._deactivateToolbars();
      this._setActionButtonState("draw");
      this._isDrawingActive = true;
      this._setWebMapPopupEnabled(false);
      this._editingOid = null;
      this.btnDeleteFeature.style.display = "none";
      this.editTargetMeta.textContent = "模式：新增";
      this._setDrawStatus("", false);
      this.drawHintText.textContent = "請在地圖左鍵逐點勾勒（按住 Ctrl 可吸附地籍邊線），雙擊完成；Esc 取消草稿。";
      this._ensureSnappingEnabled();
      this._bindSnapCursorHints();
      this._updateScaleSnapWarning();
      this._drawToolbar.activate(Draw.POLYGON);
    },

    _onPickFeature: function () {
      this._deactivateToolbars();
      this._setActionButtonState("pick");
      this._isPickingActive = true;
      this._setWebMapPopupEnabled(false);
      this._setDrawStatus("", false);
      this.drawHintText.textContent = "請點選地圖上已畫好的橘框或綠框進行修改／刪除。";
      this._mapClickHandle = this.map.on("click", lang.hitch(this, this._handlePickClick));
    },

    _handlePickClick: function (evt) {
      var pt = evt.mapPoint;
      var tol = (this.map.extent.getWidth() / this.map.width) * 8;
      var env = new Extent(pt.x - tol, pt.y - tol, pt.x + tol, pt.y + tol, this.map.spatialReference);

      var queryLayer = lang.hitch(this, function (url, modeName) {
        var qt = new QueryTask(url);
        var q = new Query();
        q.geometry = env;
        q.spatialRelationship = Query.SPATIAL_REL_INTERSECTS;
        q.returnGeometry = true;
        q.outSpatialReference = this.map.spatialReference;
        q.outFields = ["*"];
        return qt.execute(q).then(function (fs) {
          return { mode: modeName, url: url, features: fs.features || [] };
        }, function () {
          return { mode: modeName, url: url, features: [] };
        });
      });

      this._setDrawStatus("搜尋點選位置的圖框...", false);
      all([
        queryLayer(this.config.orangeTestUrl, "orange"),
        queryLayer(this.config.greenTestUrl, "green")
      ]).then(lang.hitch(this, function (results) {
        if (!this._isPickingActive) {
          return;
        }
        var picked = null;
        for (var i = 0; i < results.length; i++) {
          if (results[i].features.length > 0) {
            picked = { mode: results[i].mode, feature: results[i].features[0] };
            break;
          }
        }
        if (!picked) {
          this._setDrawStatus("此處未找到測試圖框，請再點準確一點或點「清除」退出選取。", true);
          return;
        }
        this._deactivateToolbars();
        this._loadPickedFeature(picked.mode, picked.feature);
      }));
    },

    _loadPickedFeature: function (mode, feat) {
      this._mode = mode;
      if (mode === "orange") {
        this.btnModeOrange.className = "oa-mode-btn oa-mode-orange is-selected";
        this.btnModeGreen.className = "oa-mode-btn oa-mode-green";
        this.reasonTitle.textContent = "不合格或須扣除面積原因樣態";
        this.noteTitle.textContent = "審核備註（選填，免寫面積與姓名日期）";
      } else {
        this.btnModeOrange.className = "oa-mode-btn oa-mode-orange";
        this.btnModeGreen.className = "oa-mode-btn oa-mode-green is-selected";
        this.reasonTitle.textContent = "調整／合格樣態（將併入審查意見）";
        this.noteTitle.textContent = "審查意見補充（選填，免寫面積與姓名日期）";
      }

      var attrs = feat.attributes || {};
      this._editingOid = attrs.objectid || attrs.OBJECTID;
      this.btnDeleteFeature.style.display = "inline-block";
      this.editTargetMeta.textContent = "修改 OID: " + this._editingOid;

      if (mode === "orange") {
        this.inputReason.value = attrs["不合格或須扣除面積原因樣態"] || "";
        this.inputNote.value = attrs["審核備註"] || "";
      } else {
        var op = attrs["審查意見"] || "";
        this.inputReason.value = op;
        this.inputNote.value = "";
      }
      this._renderReasonChips();
      this._updateUserStrip();
      this._processGeometry(feat.geometry);
      if (this._sketchLayer.graphics.length > 0) {
        this._setActionButtonState("pick");
        this._isEditingActive = true;
        this._setWebMapPopupEnabled(false);
        this._ensureSnappingEnabled();
        this._bindSnapCursorHints();
        this._updateScaleSnapWarning();
        this._editToolbar.activate(Edit.EDIT_VERTICES | Edit.MOVE, this._sketchLayer.graphics[0]);
      } else {
        this._setActionButtonState(null);
        this._setWebMapPopupEnabled(true);
      }
      this.drawHintText.textContent = "已載入 OID " + this._editingOid + "，可拖曳頂點（按住 Ctrl 可吸附邊線）或修改屬性後儲存。";
      this._setDrawStatus("", false);
    },

    _onDrawComplete: function (evt) {
      this._isDrawingActive = false;
      this._drawToolbar.deactivate();
      this._setActionButtonState(null);
      this._unbindSnapCursorHints();
      this._updateScaleSnapWarning();
      this._schedulePopupRestore(350);
      if (!evt || !evt.geometry || !evt.geometry.rings || !evt.geometry.rings.length) {
        this.drawHintText.textContent = "未取得有效多邊形，請重新繪製。";
        return;
      }
      this.drawHintText.textContent = "已完成繪製，請確認重疊地籍與原因後按「儲存至圖層」。";
      this._processGeometry(evt.geometry);
    },

    _refreshSketchGraphic: function () {
      this._sketchLayer.clear();
      if (!this._currentMapGeom) {
        return;
      }
      var col = this._mode === "orange" ? [245, 158, 11] : [34, 197, 94];
      var sym = new SimpleFillSymbol(
        SimpleFillSymbol.STYLE_SOLID,
        new SimpleLineSymbol(SimpleLineSymbol.STYLE_SOLID, new Color(col.concat([1])), 2.5),
        new Color(col.concat([0.22]))
      );
      this._sketchLayer.add(new Graphic(this._currentMapGeom, sym));
    },

    _processGeometry: function (geom, skipSketchRefresh) {
      this._currentMapGeom = geom;
      this._current3826Poly = this._safeSimplify(this._to3826Polygon(geom));
      if (!skipSketchRefresh) {
        this._refreshSketchGraphic();
      }

      var m2 = this._planarAreaM2(this._current3826Poly);
      var ha = m2 / 10000.0;
      this.measureCard.style.display = "block";
      this.measureAreaText.textContent = ha.toFixed(4) + " 公頃（" + Math.round(m2).toLocaleString() + " m²）";
      this.btnSaveFeature.disabled = false;

      this._queryParcelPreview(geom, this._current3826Poly);
    },

    _queryParcelPreview: function (mapGeom, poly3826) {
      var seq = ++this._previewQuerySeq;
      this._previewParcelItems = [];
      this._previewFailed = false;
      if (this.autoClipRow) {
        this.autoClipRow.style.display = "none";
      }
      this.parcelPreviewBox.innerHTML = '<div class="oa-muted">正在查詢重疊的 0513 申報地籍...</div>';
      var qt = new QueryTask(this.config.parcelLayerUrl);
      var q = new Query();
      q.geometry = mapGeom;
      q.spatialRelationship = Query.SPATIAL_REL_INTERSECTS;
      q.returnGeometry = true;
      q.outSpatialReference = new SpatialReference(3826);
      q.outFields = ["objectid", "地籍地址", "分管序號", "農產品經營者類別", "面積"];

      var drawM2 = this._planarAreaM2(poly3826);
      var thresholds = this._getThresholdSettings();

      this._previewPromise = qt.execute(q).then(lang.hitch(this, function (fs) {
        if (seq !== this._previewQuerySeq) {
          return;
        }
        var feats = fs.features || [];
        if (feats.length === 0) {
          this.parcelPreviewBox.innerHTML = '<div class="oa-muted">未與 0513 申報地籍重疊（仍可儲存，但結算時將列為無對位地籍）。</div>';
          return;
        }
        var byAddr = {};
        feats.forEach(lang.hitch(this, function (f) {
          var a = f.attributes || {};
          var addr = a["地籍地址"] || "(無地籍地址)";
          if (!byAddr[addr]) {
            byAddr[addr] = { addr: addr, rows: [], geoms3826: [], unionGeom: null, interM2: 0, pct: 0, isSliver: false, checked: true };
          }
          byAddr[addr].rows.push(a);
          if (f.geometry && f.geometry.rings) {
            var p3826 = this._to3826Polygon(f.geometry, 3826);
            if (p3826) {
              byAddr[addr].geoms3826.push(p3826);
            }
          }
        }));

        var items = [];
        Object.keys(byAddr).forEach(lang.hitch(this, function (addr) {
          var it = byAddr[addr];
          it.unionGeom = it.geoms3826.length === 1
            ? it.geoms3826[0]
            : (it.geoms3826.length > 1 ? geometryEngine.union(it.geoms3826) : null);
          if (it.unionGeom && poly3826) {
            var inter = geometryEngine.intersect(poly3826, it.unionGeom);
            it.interM2 = this._planarAreaM2(inter);
          }
          if (it.interM2 > 1e-6) {
            it.pct = drawM2 > 0 ? (it.interM2 / drawM2) * 100.0 : 0;
            it.isSliver = this._isProtrusionSliver(it.interM2, it.pct, thresholds);
            it.checked = !it.isSliver;
            items.push(it);
          }
        }));

        if (items.length === 0) {
          this.parcelPreviewBox.innerHTML = '<div class="oa-muted">僅接觸地籍邊線、無實質重疊面積（仍可儲存，但結算時將列為無對位地籍）。</div>';
          return;
        }

        items.sort(function (a, b) { return b.interM2 - a.interM2; });
        this._previewParcelItems = items;

        var html = "";
        items.forEach(lang.hitch(this, function (it, idx) {
          var interHa = it.interM2 / 10000.0;
          var declAreas = it.rows.map(function (r) {
            var fg = r["分管序號"] ? "分管" + r["分管序號"] + " " : "";
            var ar = (r["面積"] !== null && r["面積"] !== undefined) ? Number(r["面積"]).toFixed(4) + "ha" : "無面積";
            return fg + ar;
          });
          var estHtml = "";
          if (!it.isSliver && this._mode === "orange" && it.rows.length === 1 && it.rows[0]["面積"] != null) {
            var rem = Math.max(0, Number(it.rows[0]["面積"]) - interHa);
            estHtml = ' ｜ 扣除後約 <b>' + rem.toFixed(4) + ' ha</b>';
          }
          var sliverBadge = it.isSliver ? '<span class="oa-badge-sliver">疑似壓邊（預設不計）</span>' : '';

          html += '<div class="oa-parcel-item' + (it.isSliver ? ' oa-parcel-sliver' : '') + '">'
            + '<label class="oa-parcel-check-row">'
            + '<input type="checkbox" class="oa-parcel-chk" data-idx="' + idx + '"' + (it.checked ? ' checked' : '') + ' />'
            + '<span class="oa-parcel-body">'
            + '<b>' + this._esc(it.addr) + '</b>' + sliverBadge + '（申報：' + this._esc(declAreas.join(" / ")) + '）<br/>'
            + '重疊：<b>' + interHa.toFixed(4) + ' ha</b>（' + it.interM2.toFixed(1) + ' m²，占本圖框 ' + it.pct.toFixed(1) + '%）' + estHtml
            + '</span>'
            + '</label>'
            + '</div>';
        }));
        this.parcelPreviewBox.innerHTML = html;

        var chks = this.parcelPreviewBox.querySelectorAll(".oa-parcel-chk");
        for (var c = 0; c < chks.length; c++) {
          chks[c].onchange = lang.hitch(this, function (ev) {
            var i = parseInt(ev.target.getAttribute("data-idx"), 10);
            if (!isNaN(i) && this._previewParcelItems[i]) {
              this._previewParcelItems[i].checked = Boolean(ev.target.checked);
            }
          });
        }
        if (this.autoClipRow) {
          this.autoClipRow.style.display = "flex";
        }
      }), lang.hitch(this, function (err) {
        if (seq !== this._previewQuerySeq) {
          return;
        }
        this._previewFailed = true;
        this.parcelPreviewBox.innerHTML = '<div class="oa-muted">查詢 0513 失敗：' + this._esc(err.message || err) + '</div>';
      }));
    },

    _onResetDraft: function () {
      this._deactivateToolbars();
      this._setActionButtonState(null);
      this._setWebMapPopupEnabled(true);
      this._previewQuerySeq++;
      this._previewParcelItems = [];
      this._previewPromise = null;
      this._previewFailed = false;
      this._sketchLayer.clear();
      this._currentMapGeom = null;
      this._current3826Poly = null;
      this._editingOid = null;
      this.measureCard.style.display = "none";
      if (this.autoClipRow) {
        this.autoClipRow.style.display = "none";
      }
      this.btnSaveFeature.disabled = true;
      this.btnDeleteFeature.style.display = "none";
      this.editTargetMeta.textContent = "";
      this.inputReason.value = "";
      this.inputNote.value = "";
      this._renderReasonChips();
      this.drawHintText.textContent = "點「在地圖畫新範圍」後於圖面左鍵逐點勾勒，雙擊完成。";
      this._setDrawStatus("", false);
    },

    _buildAttributesForSave: function (meta) {
      var fieldMap = {};
      ((meta && meta.fields) || []).forEach(function (f) {
        fieldMap[f.name] = f;
      });
      var attrs = {};
      if (this._editingOid !== null) {
        var oidName = (meta && meta.objectIdField) || "objectid";
        attrs[oidName] = this._editingOid;
      }

      var reason = (this.inputReason.value || "").trim();
      var note = (this.inputNote.value || "").trim();

      if (this._mode === "orange") {
        attrs["抽查結果"] = "不合格";
        if (fieldMap["不合格或須扣除面積原因樣態"]) {
          attrs["不合格或須扣除面積原因樣態"] = reason || null;
        }
        if (fieldMap["審核備註"]) {
          attrs["審核備註"] = note || null;
        }
      } else {
        attrs["抽查結果"] = "合格";
        var combined = [reason, note].filter(Boolean).join("；");
        if (fieldMap["審查意見"]) {
          attrs["審查意見"] = combined || null;
        } else if (fieldMap["審核備註"]) {
          attrs["審核備註"] = combined || null;
        }
      }

      if (fieldMap["編輯者"] && fieldMap["編輯者"].editable !== false) {
        attrs["編輯者"] = this._getUsername();
      }
      if (fieldMap["編輯時間"] && fieldMap["編輯時間"].editable !== false) {
        attrs["編輯時間"] = Date.now();
      }
      return attrs;
    },

    _getClippedSavePolygon: function () {
      var poly = this._safeSimplify(this._current3826Poly);
      if (!poly || !this.chkAutoClipProtrusion || !this.chkAutoClipProtrusion.checked) {
        return { ok: true, poly: poly, clipped: false };
      }
      var items = this._previewParcelItems || [];
      var cutGeoms = [];
      items.forEach(function (it) {
        if (!it.checked && it.unionGeom) {
          cutGeoms.push(it.unionGeom);
        }
      });
      if (cutGeoms.length === 0) {
        return { ok: true, poly: poly, clipped: false };
      }
      var diffGeom = null;
      try {
        var cutUnion = cutGeoms.length === 1 ? cutGeoms[0] : geometryEngine.union(cutGeoms);
        cutUnion = this._safeSimplify(cutUnion);
        if (!cutUnion) {
          return { ok: true, poly: poly, clipped: false };
        }
        diffGeom = this._safeSimplify(geometryEngine.difference(poly, cutUnion));
      } catch (e) {
        return {
          ok: false,
          message: "壓邊鄰地幾何裁切失敗（" + (e && e.message ? e.message : e) + "），請取消「儲存時自動切除」或調整繪製範圍後再試。"
        };
      }
      if (!diffGeom || !diffGeom.rings || !diffGeom.rings.length || this._planarAreaM2(diffGeom) < 0.01) {
        return {
          ok: false,
          message: "切除未勾選之壓邊鄰地後已無剩餘有效範圍（面積過小或為空），請勾選至少一筆地籍或取消「儲存時自動切除」後再儲存。"
        };
      }
      return { ok: true, poly: diffGeom, clipped: true };
    },

    _onSaveFeature: function () {
      if (!this._current3826Poly) {
        return;
      }
      var targetUrl = this._mode === "orange" ? this.config.orangeTestUrl : this.config.greenTestUrl;
      this.btnSaveFeature.disabled = true;
      this._setDrawStatus("正在檢查壓邊切除與儲存至測試圖層...", false);

      var readyDfd = new Deferred();
      if (this._previewPromise) {
        this._previewPromise.then(function () { readyDfd.resolve(); }, function () { readyDfd.resolve(); });
      } else {
        readyDfd.resolve();
      }

      readyDfd.then(lang.hitch(this, function () {
        var clipRes = this._getClippedSavePolygon();
        if (!clipRes.ok) {
          var abortedDfd = new Deferred();
          abortedDfd.reject(new Error(clipRes.message));
          return abortedDfd;
        }
        return this._fetchLayerMeta(targetUrl).then(lang.hitch(this, function (meta) {
          var attrs = this._buildAttributesForSave(meta);
          var featPayload = {
            geometry: {
              rings: clipRes.poly.rings,
              spatialReference: { wkid: 3826 }
            },
            attributes: attrs
          };
          var content = { f: "json" };
          if (this._editingOid !== null) {
            content.updates = JSON.stringify([featPayload]);
          } else {
            content.adds = JSON.stringify([featPayload]);
          }

          return esriRequest({
            url: targetUrl + "/applyEdits",
            content: content,
            handleAs: "json"
          }, { usePost: true }).then(function (res) {
            return { res: res, clipped: clipRes.clipped };
          });
        }));
      })).then(lang.hitch(this, function (pack) {
        var res = pack.res;
        var arr = this._editingOid !== null ? (res.updateResults || []) : (res.addResults || []);
        if (!arr.length || !arr[0].success) {
          var errMsg = (arr[0] && arr[0].error && arr[0].error.description) || JSON.stringify(res);
          this._setDrawStatus("儲存失敗：" + errMsg, true);
          this.btnSaveFeature.disabled = false;
          return;
        }
        var savedOid = arr[0].objectId;
        var previewWasFailed = this._previewFailed;
        this._refreshMapLayerByUrl(targetUrl);
        this._onResetDraft();
        var clipNote = pack.clipped
          ? "（已自動切除未勾選之壓邊鄰地）"
          : (previewWasFailed && this.chkAutoClipProtrusion && this.chkAutoClipProtrusion.checked
            ? "（註：0513 查詢失敗，未執行壓邊自動切除）"
            : "");
        this._setDrawStatus("已儲存成功（OID: " + savedOid + "）" + clipNote + "！可繼續畫下一筆。", false);
      }), lang.hitch(this, function (err) {
        this._setDrawStatus("儲存失敗：" + (err.message || err), true);
        this.btnSaveFeature.disabled = false;
      }));
    },

    _onDeleteFeature: function () {
      if (this._editingOid === null) {
        return;
      }
      if (!window.confirm("確定要刪除 OID " + this._editingOid + " 嗎？")) {
        return;
      }
      var targetUrl = this._mode === "orange" ? this.config.orangeTestUrl : this.config.greenTestUrl;
      this._setDrawStatus("正在刪除...", false);
      esriRequest({
        url: targetUrl + "/applyEdits",
        content: {
          f: "json",
          deletes: String(this._editingOid)
        },
        handleAs: "json"
      }, { usePost: true }).then(lang.hitch(this, function (res) {
        var dr = (res.deleteResults || [])[0];
        if (dr && dr.success) {
          var delId = this._editingOid;
          this._refreshMapLayerByUrl(targetUrl);
          this._onResetDraft();
          this._setDrawStatus("已刪除 OID " + delId + "。", false);
        } else {
          this._setDrawStatus("刪除失敗：" + JSON.stringify(res), true);
        }
      }), lang.hitch(this, function (err) {
        this._setDrawStatus("刪除錯誤：" + (err.message || err), true);
      }));
    },

    _refreshMapLayerByUrl: function (targetUrl) {
      var norm = targetUrl.replace(/\/+$/, "").toLowerCase();
      (this.map.graphicsLayerIds || []).forEach(lang.hitch(this, function (lid) {
        var lyr = this.map.getLayer(lid);
        if (lyr && lyr.url && lyr.url.replace(/\/+$/, "").toLowerCase() === norm && lyr.refresh) {
          lyr.refresh();
        }
      }));
    },

    _setDrawStatus: function (msg, isError) {
      this.drawStatusText.textContent = msg;
      this.drawStatusText.className = isError ? "oa-status is-error" : "oa-status";
    },

    // ====== 分頁 2：空間結算與下載 CSV ======
    _formatUtcDate: function (val) {
      if (val === null || val === undefined || val === "") {
        return "";
      }
      if (typeof val === "number" && !isNaN(val)) {
        var d = new Date(val);
        if (isNaN(d.getTime())) {
          return "";
        }
        var yyyy = d.getUTCFullYear();
        var mm = String(d.getUTCMonth() + 1);
        if (mm.length < 2) mm = "0" + mm;
        var dd = String(d.getUTCDate());
        if (dd.length < 2) dd = "0" + dd;
        return yyyy + "-" + mm + "-" + dd;
      }
      return String(val);
    },

    _queryAllPaged: function (url, whereClause, geomExtent) {
      var all = [];
      var fetchPage = lang.hitch(this, function (offset) {
        var content = {
          f: "json",
          where: whereClause,
          outFields: "*",
          returnGeometry: "true",
          outSR: "3826",
          orderByFields: "objectid ASC",
          resultOffset: offset,
          resultRecordCount: 2000
        };
        if (geomExtent) {
          content.geometry = JSON.stringify(geomExtent.toJson());
          content.geometryType = "esriGeometryEnvelope";
          content.inSR = String(geomExtent.spatialReference.latestWkid || geomExtent.spatialReference.wkid || 3857);
          content.spatialRel = "esriSpatialRelIntersects";
        }
        return esriRequest({
          url: url + "/query",
          content: content,
          handleAs: "json"
        }, { usePost: true }).then(function (res) {
          var feats = res.features || [];
          all = all.concat(feats);
          if (feats.length > 0 && (feats.length >= 2000 || res.exceededTransferLimit)) {
            return fetchPage(offset + feats.length);
          }
          return all;
        });
      });
      return fetchPage(0);
    },

    _queryParcelsForPolys: function (polys3826) {
      if (!polys3826.length) {
        var dfd = new Deferred();
        dfd.resolve([]);
        return dfd;
      }
      // 分批以聯集查詢 0513，並於單批達上限時自動分頁補齊
      var chunkSize = 40;
      var chunks = [];
      for (var i = 0; i < polys3826.length; i += chunkSize) {
        chunks.push(polys3826.slice(i, i + chunkSize));
      }
      var parcelMap = {};
      var idx = 0;

      var runNext = lang.hitch(this, function () {
        if (idx >= chunks.length) {
          return Object.keys(parcelMap).map(function (k) { return parcelMap[k]; });
        }
        var batchIdx = idx++;
        var batch = chunks[batchIdx];
        this._setSettleStatus("正在對位 0513 申報地籍（批次 " + (batchIdx + 1) + " / " + chunks.length + "）...", false);
        var unionGeom = batch.length === 1 ? batch[0] : geometryEngine.union(batch);
        if (!unionGeom || !unionGeom.rings) {
          return runNext();
        }
        var geomJson = JSON.stringify({ rings: unionGeom.rings, spatialReference: { wkid: 3826 } });

        var fetchBatchPage = lang.hitch(this, function (offset) {
          return esriRequest({
            url: this.config.parcelLayerUrl + "/query",
            content: {
              f: "json",
              where: "1=1",
              geometry: geomJson,
              geometryType: "esriGeometryPolygon",
              inSR: "3826",
              spatialRel: "esriSpatialRelIntersects",
              outFields: "*",
              returnGeometry: "true",
              outSR: "3826",
              orderByFields: "objectid ASC",
              resultOffset: offset,
              resultRecordCount: 2000
            },
            handleAs: "json"
          }, { usePost: true }).then(function (res) {
            var feats = res.features || [];
            feats.forEach(function (f) {
              var oid = f.attributes.objectid !== undefined ? f.attributes.objectid : f.attributes.OBJECTID;
              if (oid !== undefined && !parcelMap[oid]) {
                parcelMap[oid] = f;
              }
            });
            if (feats.length > 0 && (feats.length >= 2000 || res.exceededTransferLimit)) {
              return fetchBatchPage(offset + feats.length);
            }
            return runNext();
          });
        });

        return fetchBatchPage(0);
      });
      return runNext();
    },

    _onRunSettlement: function () {
      var src = this.selectDataSource.value;
      var scope = this.selectScope.value;
      var thresholds = this._getThresholdSettings();
      var attributionMode = this.selectAttributionMode ? this.selectAttributionMode.value : "threshold";
      var orangeUrl = src === "test" ? this.config.orangeTestUrl : this.config.orangeProdUrl;
      var greenUrl = src === "test" ? this.config.greenTestUrl : this.config.greenProdUrl;
      var extentArg = scope === "extent" ? this.map.extent : null;

      this.btnRunSettle.disabled = true;
      this.settleResultCard.style.display = "none";
      this._setSettleStatus("讀取橘框與綠框圖層中...", false);

      all([
        this._queryAllPaged(orangeUrl, "1=1", extentArg),
        this._queryAllPaged(greenUrl, "1=1", extentArg)
      ]).then(lang.hitch(this, function (resPair) {
        var orangeFeats = resPair[0];
        var greenFeats = resPair[1];
        if (orangeFeats.length === 0 && greenFeats.length === 0) {
          this._setSettleStatus("此範圍內目前沒有繪製圖框資料。", false);
          this.btnRunSettle.disabled = false;
          return;
        }
        this._setSettleStatus("已讀取橘框 " + orangeFeats.length + " 筆、綠框 " + greenFeats.length + " 筆，準備對位 0513...", false);

        var allPolys = [];
        orangeFeats.forEach(lang.hitch(this, function (f) {
          if (f.geometry && f.geometry.rings) {
            f._p3826 = this._safeSimplify(this._to3826Polygon(f.geometry, 3826));
            if (f._p3826) allPolys.push(f._p3826);
          }
        }));
        greenFeats.forEach(lang.hitch(this, function (f) {
          if (f.geometry && f.geometry.rings) {
            f._p3826 = this._safeSimplify(this._to3826Polygon(f.geometry, 3826));
            if (f._p3826) allPolys.push(f._p3826);
          }
        }));

        return this._queryParcelsForPolys(allPolys).then(lang.hitch(this, function (parcelFeats) {
          this._computeSettlementTables(orangeFeats, greenFeats, parcelFeats, thresholds, attributionMode);
          this.btnRunSettle.disabled = false;
        }));
      })).otherwise(lang.hitch(this, function (err) {
        this._setSettleStatus("結算過程發生錯誤：" + (err.message || err), true);
        this.btnRunSettle.disabled = false;
      }));
    },

    _computeSettlementTables: function (orangeFeats, greenFeats, parcelFeats, thresholds, attributionMode) {
      // 依地籍地址分組 0513 幾何與申報列
      var addrGroups = {};
      parcelFeats.forEach(lang.hitch(this, function (pf) {
        var a = pf.attributes || {};
        var addr = a["地籍地址"] || "(無地籍地址)";
        if (!addrGroups[addr]) {
          addrGroups[addr] = {
            addr: addr,
            rows: [],
            geoms3826: []
          };
        }
        addrGroups[addr].rows.push(a);
        if (pf.geometry && pf.geometry.rings) {
          var p3826 = this._to3826Polygon(pf.geometry, 3826);
          if (p3826) addrGroups[addr].geoms3826.push(p3826);
        }
      }));

      // 預計算每個地籍的聯集幾何（避免同一地號多筆分管重複相交）
      Object.keys(addrGroups).forEach(function (addr) {
        var gList = addrGroups[addr].geoms3826;
        addrGroups[addr].unionGeom = gList.length === 1 ? gList[0] : (gList.length > 1 ? geometryEngine.union(gList) : null);
      });

      var detailRows = [];
      var addrResults = {};
      var noMatchCount = 0;

      // 輔助處理每筆繪製圖徵對應所有交集地號
      var matchDrawn = lang.hitch(this, function (feats, kindLabel) {
        feats.forEach(lang.hitch(this, function (f) {
          var attrs = f.attributes || {};
          var oid = attrs.objectid !== undefined ? attrs.objectid : attrs.OBJECTID;
          var p3826 = f._p3826;
          var drawM2 = this._planarAreaM2(p3826);
          var drawAreaHa = drawM2 / 10000.0;
          var resVal = attrs["抽查結果"] || "(未選)";
          var isDeduct = (kindLabel === "橘框" && resVal !== "合格");
          var reason = kindLabel === "橘框"
            ? (attrs["不合格或須扣除面積原因樣態"] || "")
            : (attrs["審查意見"] || "");
          var note = kindLabel === "橘框" ? (attrs["審核備註"] || "") : "";
          var editor = attrs["編輯者"] || "";

          if (!p3826) {
            detailRows.push({
              圖層類別: kindLabel, OBJECTID: oid, 抽查結果: resVal,
              繪製總面積_公頃: "0.0000", 對應地籍地址: "(空幾何)", 重疊面積_公頃: "0.0000",
              "重疊面積_m²": "0.0", "占本圖框比例_%": "0.00",
              是否計入扣除: "否", 原因樣態: reason, 備註: note, 編輯者: editor
            });
            noMatchCount++;
            return;
          }

          var hits = [];
          Object.keys(addrGroups).forEach(lang.hitch(this, function (addr) {
            var grp = addrGroups[addr];
            if (!grp.unionGeom || geometryEngine.disjoint(p3826, grp.unionGeom)) {
              return;
            }
            var inter = geometryEngine.intersect(p3826, grp.unionGeom);
            var interM2 = this._planarAreaM2(inter);
            if (interM2 <= 1e-6) {
              return;
            }
            var pct = drawM2 > 0 ? (interM2 / drawM2) * 100.0 : 0;
            hits.push({
              addr: addr,
              inter: inter,
              interM2: interM2,
              pct: pct
            });
          }));

          if (hits.length === 0) {
            noMatchCount++;
            detailRows.push({
              圖層類別: kindLabel, OBJECTID: oid, 抽查結果: resVal,
              繪製總面積_公頃: drawAreaHa.toFixed(4), 對應地籍地址: "(未對到0513地籍)",
              重疊面積_公頃: "0.0000", "重疊面積_m²": "0.0", "占本圖框比例_%": "0.00",
              是否計入扣除: "待人工確認",
              原因樣態: reason, 備註: note, 編輯者: editor
            });
            return;
          }

          hits.sort(function (a, b) { return b.interM2 - a.interM2; });

          hits.forEach(lang.hitch(this, function (hit, hitIdx) {
            var interHa = hit.interM2 / 10000.0;
            var skipReason = null;
            if (attributionMode === "dominant") {
              if (hitIdx > 0) {
                skipReason = "略過(非最大重疊地籍)";
              } else if (hit.interM2 < thresholds.minSliverM2) {
                skipReason = "略過(壓邊<" + thresholds.minSliverM2 + "m²)";
              }
            } else {
              if (this._isProtrusionSliver(hit.interM2, hit.pct, thresholds)) {
                skipReason = "略過(壓邊誤差)";
              }
            }

            detailRows.push({
              圖層類別: kindLabel,
              OBJECTID: oid,
              抽查結果: resVal,
              繪製總面積_公頃: drawAreaHa.toFixed(4),
              對應地籍地址: hit.addr,
              重疊面積_公頃: interHa.toFixed(4),
              "重疊面積_m²": hit.interM2.toFixed(2),
              "占本圖框比例_%": hit.pct.toFixed(2),
              是否計入扣除: skipReason || (isDeduct ? "是(扣除)" : "否(合格/調整)"),
              原因樣態: reason,
              備註: note,
              編輯者: editor
            });

            if (skipReason) {
              return;
            }
            if (!addrResults[hit.addr]) {
              addrResults[hit.addr] = {
                deductClips: [],
                greenClips: [],
                reasons: [],
                notes: [],
                editors: [],
                greenReasons: []
              };
            }
            var ar = addrResults[hit.addr];
            if (isDeduct) {
              ar.deductClips.push(hit.inter);
              if (reason && ar.reasons.indexOf(reason) < 0) ar.reasons.push(reason);
              if (note && ar.notes.indexOf(note) < 0) ar.notes.push(note);
            } else {
              ar.greenClips.push(hit.inter);
              if (reason && ar.greenReasons.indexOf(reason) < 0) ar.greenReasons.push(reason);
            }
            if (editor && ar.editors.indexOf(editor) < 0) ar.editors.push(editor);
          }));
        }));
      });

      matchDrawn(orangeFeats, "橘框");
      matchDrawn(greenFeats, "綠框");

      // 彙整地籍結算總表（先輸出 0513 全部申報欄位，最後接上計算與彙整結果）
      var summaryRows = [];
      var totalDeductHa = 0;
      var matchedAddrs = Object.keys(addrResults);
      var valOrEmpty = function (v) {
        return (v === null || v === undefined) ? "" : v;
      };

      matchedAddrs.forEach(lang.hitch(this, function (addr) {
        var ar = addrResults[addr];
        var grp = addrGroups[addr];

        var deductUnion = ar.deductClips.length === 0 ? null : (ar.deductClips.length === 1 ? ar.deductClips[0] : geometryEngine.union(ar.deductClips));
        var deductHa = this._planarAreaM2(deductUnion) / 10000.0;
        totalDeductHa += deductHa;

        var greenUnion = ar.greenClips.length === 0 ? null : (ar.greenClips.length === 1 ? ar.greenClips[0] : geometryEngine.union(ar.greenClips));
        var greenHa = this._planarAreaM2(greenUnion) / 10000.0;

        // 若同時有綠框和橘框，計算「綠框內被橘框扣掉的部分」供精準對照
        var deductInGreenHa = 0;
        if (greenUnion && deductUnion && !geometryEngine.disjoint(greenUnion, deductUnion)) {
          deductInGreenHa = this._planarAreaM2(geometryEngine.intersect(greenUnion, deductUnion)) / 10000.0;
        }

        var modeTag = (greenHa > 0 && deductHa > 0) ? "綠框調整+橘框扣除"
          : (greenHa > 0 ? "僅綠框合格/調整" : "僅橘框扣除");

        grp.rows.forEach(lang.hitch(this, function (r) {
          var decl = (r["面積"] !== null && r["面積"] !== undefined && r["面積"] !== "") ? Number(r["面積"]) : null;
          var afterDecl = decl !== null && !isNaN(decl) ? Math.max(0, decl - deductHa).toFixed(4) : "";
          var afterGreen = greenHa > 0 ? Math.max(0, greenHa - deductInGreenHa).toFixed(4) : "";
          var rowOid = (r.objectid !== null && r.objectid !== undefined) ? r.objectid : valOrEmpty(r.OBJECTID);

          summaryRows.push({
            objectid: rowOid,
            地籍地址: valOrEmpty(r["地籍地址"]) || addr,
            農產品經營者類別: valOrEmpty(r["農產品經營者類別"]),
            證書字號_有機: valOrEmpty(r["證書字號_有機"]),
            證書字號_轉型期: valOrEmpty(r["證書字號_轉型期"]),
            首次通過驗證日: this._formatUtcDate(r["首次通過驗證日"]),
            首次通過登錄日: this._formatUtcDate(r["首次通過登錄日"]),
            證書效期_友善效期: this._formatUtcDate(r["證書效期_友善效期"]),
            驗證狀態_友善狀態: valOrEmpty(r["驗證狀態_友善狀態"]),
            分管序號: valOrEmpty(r["分管序號"]),
            坵塊序號: valOrEmpty(r["坵塊序號"]),
            面積: valOrEmpty(r["面積"]),
            產品範圍: valOrEmpty(r["產品範圍"]),
            統一名稱: valOrEmpty(r["統一名稱"]),
            實際種植面積: valOrEmpty(r["實際種植面積"]),
            同地號0513筆數: grp.rows.length,
            處理模式: modeTag,
            綠框調整面積_公頃: greenHa > 0 ? greenHa.toFixed(4) : "",
            實際扣除面積_公頃: deductHa.toFixed(4),
            依申報扣除後面積_公頃: afterDecl,
            依綠框扣除後面積_公頃: afterGreen,
            扣除原因彙整: ar.reasons.join("；"),
            綠框調整意見: ar.greenReasons.join("；"),
            審核備註彙整: ar.notes.join("；"),
            編輯者: ar.editors.join("、")
          });
        }));
      }));

      this._lastSettleSummary = summaryRows;
      this._lastSettleDetails = detailRows;

      this.settleSummaryBox.innerHTML =
        '<div class="oa-stat-box">對位地籍數<strong>' + matchedAddrs.length + ' 筆</strong></div>'
        + '<div class="oa-stat-box">輸出申報列數<strong>' + summaryRows.length + ' 列</strong></div>'
        + '<div class="oa-stat-box">實際淨扣除總面積<strong>' + totalDeductHa.toFixed(4) + ' ha</strong></div>'
        + '<div class="oa-stat-box">未對到0513圖框<strong>' + noMatchCount + ' 筆</strong></div>';

      this.settleResultCard.style.display = "block";
      this._setSettleStatus("空間結算完成！請點下方按鈕下載 CSV。", false);
    },

    _onDownloadSummaryCsv: function () {
      if (!this._lastSettleSummary || !this._lastSettleSummary.length) {
        this._setSettleStatus("沒有符合門檻的對位地籍可匯出總表（可先下載明細表查看原因）。", false);
        return;
      }
      var headers = [
        "objectid",
        "地籍地址",
        "農產品經營者類別",
        "證書字號_有機",
        "證書字號_轉型期",
        "首次通過驗證日",
        "首次通過登錄日",
        "證書效期_友善效期",
        "驗證狀態_友善狀態",
        "分管序號",
        "坵塊序號",
        "面積",
        "產品範圍",
        "統一名稱",
        "實際種植面積",
        "同地號0513筆數",
        "處理模式",
        "綠框調整面積_公頃",
        "實際扣除面積_公頃",
        "依申報扣除後面積_公頃",
        "依綠框扣除後面積_公頃",
        "扣除原因彙整",
        "綠框調整意見",
        "審核備註彙整",
        "編輯者"
      ];
      this._downloadCsv(headers, this._lastSettleSummary, "有機抽查_地籍核定結算總表.csv");
    },

    _onDownloadDetailCsv: function () {
      if (!this._lastSettleDetails || !this._lastSettleDetails.length) {
        this._setSettleStatus("目前沒有對位明細資料可下載。", false);
        return;
      }
      var headers = ["圖層類別", "OBJECTID", "抽查結果", "繪製總面積_公頃", "對應地籍地址", "重疊面積_公頃", "重疊面積_m²", "占本圖框比例_%", "是否計入扣除", "原因樣態", "備註", "編輯者"];
      this._downloadCsv(headers, this._lastSettleDetails, "有機抽查_繪製與地籍對位明細.csv");
    },

    _downloadCsv: function (headers, rows, filename) {
      var csvEscape = function (v) {
        var s = (v === null || v === undefined) ? "" : String(v);
        if (s.indexOf('"') >= 0 || s.indexOf(",") >= 0 || s.indexOf("\n") >= 0 || s.indexOf("\r") >= 0) {
          return '"' + s.replace(/"/g, '""') + '"';
        }
        return s;
      };
      var lines = [headers.map(csvEscape).join(",")];
      rows.forEach(function (r) {
        lines.push(headers.map(function (h) { return csvEscape(r[h]); }).join(","));
      });
      var blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    },

    _setSettleStatus: function (msg, isError) {
      this.settleStatusText.textContent = msg;
      this.settleStatusText.className = isError ? "oa-status is-error" : "oa-status";
    },

    _esc: function (s) {
      return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    }
  });
});
