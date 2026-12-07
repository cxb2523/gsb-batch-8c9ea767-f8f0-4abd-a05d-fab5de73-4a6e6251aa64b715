import React, { useState, useEffect, useRef } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { TextField, Button, Typography, Paper } from '@material-ui/core';
import ChipInput from 'material-ui-chip-input';
import FileBase from 'react-file-base64';

import { createPost, updatePost } from '../../actions/posts';
import { showWarning } from '../Common/showMessage/showMessage';
import { generateThumbnail } from '../../utils/imageThumbnail';
import { toEditablePost, applyUploadedFile, applyThumbnailResult } from '../../utils/postImage';

import useStyles from './styles';

const FIELDS_CONFIG = [
  { name: 'title',label: 'Title' },
  { name: 'message', label: 'Description', multiline: true, rows: 4 }
]

const EMPTY_POST_DATA = { creator: '', creatorId: '', title: '', message: '', tags: [], selectedFile: '', thumbnailFile: '' };

const Form = ({ id, setEditingPostId, currentPage }) => {
  const classes = useStyles();
  const formRef = useRef();
  const dispatch = useDispatch();
  const editingPost = useSelector((state) => {
    const { posts } = state.posts;
    return posts.find((post) => {
      return post._id === id;
    });
  });

  const userInfo = JSON.parse(localStorage.getItem('userInfo'));
  const [postData , setPostData] = useState({ ...EMPTY_POST_DATA, creator: userInfo?.name || '', creatorId: userInfo?.id || '' });
  const [isProcessingFile, setIsProcessingFile] = useState(false);

  const onFieldChange = (e, fieldName) => {
    if (fieldName === 'tags') {
      setPostData({ ...postData, [fieldName]: e.target.value.split(',') });
    } else {
      setPostData({ ...postData, [fieldName]: e.target.value });
    }
  }

  const clear = () => {
    setPostData({ ...EMPTY_POST_DATA, creator: userInfo?.name || '', creatorId: userInfo?.id || '' });
    setEditingPostId(null);
    formRef.current.reset();
  }

  const uploadFile = async (file) => {
    // Reject non-image files without touching the current image/thumbnail.
    const { next, warning, needThumbnail } = applyUploadedFile(postData, file?.base64);
    if (!needThumbnail) {
      setPostData(next);
      if (warning) {
        showWarning(warning);
      }
      return;
    }

    setIsProcessingFile(true);
    const result = await generateThumbnail(next.selectedFile);
    setIsProcessingFile(false);

    if (!result.ok) {
      showWarning('Thumbnail generation failed, the original image was kept and the post can still be submitted.');
    }
    // Success replaces original + thumbnail together; failure keeps the new
    // original and uses it as the thumbnail fallback (posting is not blocked).
    setPostData(applyThumbnailResult(next, next.selectedFile, result));
  }

  const onSubmit = async (e) => {
    e.preventDefault();
    // If no new image was selected while editing, `thumbnailFile` still holds
    // the previous value and is sent along with the unchanged original image.
    if(id) {
      dispatch(updatePost(id, postData, currentPage));
    } else {
      dispatch(createPost(postData));
    }
    clear();
  }

  const handleAddTag = (tag) => {
    setPostData({ ...postData, tags: postData.tags.concat(tag) });
  }

  const handleRemoveTag = (removedTag) => {
    setPostData({ ...postData, tags: postData.tags.filter((tag) => tag !== removedTag) });
  }

  useEffect(() => {
    if (editingPost) {
      setPostData(toEditablePost(editingPost));
    };
  }, [editingPost]);

  if (!userInfo?.name) {
    return (
      <Paper className={classes.paper}>
        <Typography variant="h6" align="center">
          Login for create or like a post
        </Typography>
      </Paper>
    );
  }

  return (
    <Paper className={classes.paper}>
      <form autoComplete='off' noValidate className={`${classes.root} ${classes.form}`} onSubmit={onSubmit} ref={formRef}>
        <Typography variant='h6'>{ `${id ? 'Update': 'Create'} Post` }</Typography>
          {
            FIELDS_CONFIG.map((field) => {
              const { name, label, multiline = false, rows } = field;
              return <TextField value={postData[name]} onChange={(e) => onFieldChange(e, name)} name={name} label={label} multiline={multiline} key={name} rows={rows} variant='outlined' fullWidth />
            })
          }
          <div  className={classes.chipInput}>
            <ChipInput
              name="tags"
              label="Tag"
              variant="outlined"
              fullWidth
              value={postData.tags}
              onAdd={(tag) => handleAddTag(tag)}
              onDelete={(tag) => handleRemoveTag(tag)}
            />
          </div>
          <div className={classes.filedInput} >
            <FileBase onDone={uploadFile} />
          </div>
          {isProcessingFile && (
            <Typography className={classes.thumbnailHint} variant="body2" color="textSecondary">
              Generating thumbnail...
            </Typography>
          )}
        <Button className={classes.buttonSubmit} variant='contained' color='primary' size='large' type='submit' fullWidth disabled={isProcessingFile}>Submit</Button>
        <Button variant='contained' color='secondary' size='small' fullWidth onClick={clear}>clear</Button>
      </form>
    </Paper>
  )
};

export default Form;
