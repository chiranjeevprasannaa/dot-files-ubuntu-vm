local function plain_java_root(path)
  local dir = vim.fs.dirname(path)
  while dir do
    local src = dir .. "/src"
    local stat = vim.uv.fs_stat(src)
    if stat and stat.type == "directory" and path:sub(1, #src + 1) == src .. "/" then
      return dir
    end
    local parent = vim.fs.dirname(dir)
    if parent == dir then
      break
    end
    dir = parent
  end
end

return {
  {
    "mfussenegger/nvim-jdtls",
    opts = function(_, opts)
      opts.root_dir = function(path)
        return plain_java_root(path) or vim.fs.root(path, vim.lsp.config.jdtls.root_markers)
      end
      opts.project_name = function(root)
        return root and (vim.fs.basename(root) .. "-" .. vim.fn.sha256(root):sub(1, 12))
      end
      opts.settings.java.project = vim.tbl_deep_extend("force", opts.settings.java.project or {}, {
        sourcePaths = { "src" },
      })
    end,
  },
}
